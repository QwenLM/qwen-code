/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonInboxCase,
  DaemonInboxCaseDetail,
  DaemonInboxDecision,
} from '@qwen-code/sdk/daemon';

export type InboxCaseOutcomeKind =
  | 'verified_completed'
  | 'completed_unverified'
  | 'cancelled'
  | 'readonly_diagnosed'
  | 'delivery_uncertain'
  | 'dispatch_failed'
  | 'not_delivered'
  | 'needs_attention_retry'
  | 'in_progress'
  | 'none';

export type InboxCaseOutcomeSeverity = 'ok' | 'info' | 'warning' | 'error';

export interface InboxCaseOutcome {
  readonly kind: InboxCaseOutcomeKind;
  readonly severity: InboxCaseOutcomeSeverity;
  readonly isTerminal: boolean;
  readonly isAnomaly: boolean;
  readonly evidencedSessionId?: string;
  readonly durationMs?: number;
  readonly attempts: number;
  readonly latestReason?: string;
  readonly verifiedAt?: number;
  readonly finishedAt?: number;
}

type HistoryEntry = DaemonInboxCaseDetail['history'][number];

const DELIVERY_REASONS = new Set([
  'intent',
  'receipt_unknown',
  'receipt',
  'not_delivered',
  'dispatch_failed',
  'bound',
  'late_receipt',
]);

const SESSION_ACTIONS = new Set<DaemonInboxDecision['action']>([
  'create_session',
  'dispatch_playbook',
  'resume_session',
]);

const NON_SESSION_COMPLETION_ACTIONS = new Set<DaemonInboxDecision['action']>([
  'dismiss_event',
  'complete_case',
]);

const IN_PROGRESS_STATES = new Set<DaemonInboxCase['state']>([
  'pending',
  'analyzing',
  'ready',
  'dispatching',
  'running',
  'verifying',
]);

const NEW_EVENT_BOUNDARY_REASONS = new Set([
  'evidence',
  'pr_ready_to_merge',
  'pr_merged_cleanup',
  'human_review',
]);

const NO_DECISION_KEY = '__no_decision__';

export function isInboxDeliveryBoundary(reason: string | undefined): boolean {
  return (
    reason === 'retry' ||
    reason === 'redirect' ||
    (reason !== undefined && NEW_EVENT_BOUNDARY_REASONS.has(reason))
  );
}

function normalizeAttempts(attempts: number): number {
  if (
    typeof attempts !== 'number' ||
    !Number.isFinite(attempts) ||
    attempts <= 0
  )
    return 0;
  return Math.floor(attempts);
}

function normalizeNonNegativeTime(
  value: number | undefined,
): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    return undefined;
  return value;
}

function computeDurationMs(item: DaemonInboxCase): number | undefined {
  const created = normalizeNonNegativeTime(item.createdAt);
  const updated = normalizeNonNegativeTime(item.updatedAt);
  if (created === undefined || updated === undefined || updated < created)
    return undefined;
  return updated - created;
}

function normalizeSessionId(sessionId: string | undefined): string | undefined {
  if (typeof sessionId !== 'string') return undefined;
  const trimmed = sessionId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function latestDeliveryByDecision(
  history: readonly HistoryEntry[],
  fromIndex = 0,
): Map<string, HistoryEntry> {
  const byDecision = new Map<string, HistoryEntry>();
  for (let i = fromIndex; i < history.length; i += 1) {
    const entry = history[i];
    if (entry && DELIVERY_REASONS.has(entry.reason)) {
      byDecision.set(entry.decisionId ?? NO_DECISION_KEY, entry);
    }
  }
  return byDecision;
}

function latestRetryIndex(history: readonly HistoryEntry[]): number {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i]?.reason === 'retry') return i;
  }
  return -1;
}

function resolveRelevantDelivery(
  decisionId: string | undefined,
  byDecision: ReadonlyMap<string, HistoryEntry>,
  history: readonly HistoryEntry[],
): HistoryEntry | undefined {
  if (decisionId) {
    return byDecision.get(decisionId);
  }
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i];
    if (!entry) continue;
    if (isInboxDeliveryBoundary(entry.reason)) return undefined;
    if (DELIVERY_REASONS.has(entry.reason)) {
      return entry;
    }
  }
  return undefined;
}

function hasUnresolvedReceiptUnknown(
  byDecision: ReadonlyMap<string, HistoryEntry>,
): HistoryEntry | undefined {
  let latest: HistoryEntry | undefined;
  for (const entry of byDecision.values()) {
    if (entry.reason === 'receipt_unknown') {
      latest = entry;
    }
  }
  return latest;
}

function resolveEvidencedSessionId(
  item: DaemonInboxCase,
  history: readonly HistoryEntry[],
  currentDelivery: HistoryEntry | undefined,
  isReadonlyDiagnosed: boolean,
): string | undefined {
  const sessionId = normalizeSessionId(item.sessionId);
  if (!sessionId) return undefined;

  const { state, decision } = item;

  if (decision) {
    if (
      decision.action === 'resume_session' ||
      decision.action === 'dispatch_playbook'
    ) {
      if (sessionId !== decision.targetSessionId) return undefined;
      if (
        currentDelivery &&
        (currentDelivery.reason === 'receipt_unknown' ||
          currentDelivery.reason === 'not_delivered' ||
          currentDelivery.reason === 'dispatch_failed' ||
          currentDelivery.reason === 'intent')
      ) {
        return undefined;
      }
      if (
        state === 'running' ||
        state === 'verifying' ||
        (currentDelivery?.state === 'running' &&
          currentDelivery.reason === 'receipt')
      ) {
        return sessionId;
      }
      return undefined;
    }

    if (decision.action === 'create_session') {
      if (currentDelivery?.reason === 'bound') {
        return sessionId;
      }
      return undefined;
    }

    return undefined;
  }

  // After recordReadOnlyDiagnosis clears the plan, prove acceptance by matching
  // the readonly_diagnosis_ready decisionId back to a prior running receipt.
  if (isReadonlyDiagnosed) {
    const last = history.at(-1);
    const diagnosisDecisionId = last?.decisionId;
    if (!diagnosisDecisionId) return undefined;
    let receiptIndex = -1;
    for (let i = 0; i < history.length; i += 1) {
      const entry = history[i];
      if (
        entry &&
        entry.decisionId === diagnosisDecisionId &&
        entry.state === 'running' &&
        entry.reason === 'receipt'
      ) {
        receiptIndex = i;
      }
    }
    if (receiptIndex < 0) return undefined;
    for (let i = receiptIndex + 1; i < history.length; i += 1) {
      const entry = history[i];
      if (
        entry &&
        (entry.reason === 'redirect' ||
          entry.reason === 'not_delivered' ||
          entry.reason === 'dispatch_failed' ||
          entry.reason === 'receipt_unknown')
      ) {
        return undefined;
      }
    }
    return sessionId;
  }

  return undefined;
}

function matchesDecisionScope(
  entry: HistoryEntry,
  decisionId: string | undefined,
): boolean {
  return !decisionId || !entry.decisionId || entry.decisionId === decisionId;
}

function decisionWindowStart(
  history: readonly HistoryEntry[],
  decisionId: string | undefined,
): number {
  if (!decisionId) return 0;
  const firstIndex = history.findIndex(
    (entry) => entry.decisionId === decisionId,
  );
  return firstIndex >= 0 ? firstIndex : 0;
}

function findLatestVerifyingAt(
  history: readonly HistoryEntry[],
  decisionId: string | undefined,
): number | undefined {
  let latest: number | undefined;
  const start = decisionWindowStart(history, decisionId);
  for (let i = start; i < history.length; i += 1) {
    const entry = history[i];
    if (
      entry &&
      entry.state === 'verifying' &&
      matchesDecisionScope(entry, decisionId)
    ) {
      latest = normalizeNonNegativeTime(entry.at) ?? latest;
    }
  }
  return latest;
}

function hasMatchingStateInHistory(
  history: readonly HistoryEntry[],
  targetState: DaemonInboxCase['state'],
  decisionId: string | undefined,
): boolean {
  const start = decisionWindowStart(history, decisionId);
  for (let i = start; i < history.length; i += 1) {
    const entry = history[i];
    if (
      entry &&
      entry.state === targetState &&
      matchesDecisionScope(entry, decisionId)
    ) {
      return true;
    }
  }
  return false;
}

export function classifyInboxCaseOutcome(
  item: DaemonInboxCase,
  history?: DaemonInboxCaseDetail['history'],
): InboxCaseOutcome {
  const entries = history ?? [];
  const attempts = normalizeAttempts(item.attempts);
  const durationMs = computeDurationMs(item);
  const isTerminal = item.state === 'completed' || item.state === 'cancelled';
  const finishedAt = isTerminal
    ? normalizeNonNegativeTime(item.updatedAt)
    : undefined;
  const decisionId = item.decision?.id;
  const verifiedAt = findLatestVerifyingAt(entries, decisionId);
  const deliveryByDecision = latestDeliveryByDecision(entries);
  const currentDelivery = resolveRelevantDelivery(
    decisionId,
    deliveryByDecision,
    entries,
  );
  const lastEntry = entries.at(-1);

  const unresolvedByDecision = decisionId
    ? latestDeliveryByDecision(
        entries
          .slice(decisionWindowStart(entries, decisionId))
          .filter((entry) => matchesDecisionScope(entry, decisionId)),
      )
    : latestDeliveryByDecision(entries, latestRetryIndex(entries) + 1);
  const unresolvedUnknown = hasUnresolvedReceiptUnknown(unresolvedByDecision);
  const cancelledWithUnresolvedIntent =
    item.state === 'cancelled' && currentDelivery?.reason === 'intent';

  if (unresolvedUnknown || cancelledWithUnresolvedIntent) {
    return {
      kind: 'delivery_uncertain',
      severity: 'error',
      isTerminal,
      isAnomaly: true,
      ...(durationMs !== undefined ? { durationMs } : {}),
      attempts,
      latestReason: unresolvedUnknown?.reason ?? currentDelivery?.reason,
      ...(verifiedAt !== undefined ? { verifiedAt } : {}),
      ...(finishedAt !== undefined ? { finishedAt } : {}),
    };
  }

  if (currentDelivery?.reason === 'dispatch_failed') {
    return {
      kind: 'dispatch_failed',
      severity: 'error',
      isTerminal,
      isAnomaly: true,
      ...(durationMs !== undefined ? { durationMs } : {}),
      attempts,
      latestReason: 'dispatch_failed',
      ...(verifiedAt !== undefined ? { verifiedAt } : {}),
      ...(finishedAt !== undefined ? { finishedAt } : {}),
    };
  }

  const isReadonlyDiagnosed =
    item.state === 'awaiting_user' &&
    lastEntry?.reason === 'readonly_diagnosis_ready';

  const evidencedSessionId = resolveEvidencedSessionId(
    item,
    entries,
    currentDelivery,
    isReadonlyDiagnosed,
  );

  if (item.state === 'completed') {
    const action = item.decision?.action;
    const isNonSessionCompletion =
      action !== undefined && NON_SESSION_COMPLETION_ACTIONS.has(action);
    const isSessionAction = action !== undefined && SESSION_ACTIONS.has(action);
    const hasVerifyingEvidence = hasMatchingStateInHistory(
      entries,
      'verifying',
      decisionId,
    );
    const hasCompletedEvidence = hasMatchingStateInHistory(
      entries,
      'completed',
      decisionId,
    );

    const verified = isNonSessionCompletion
      ? true
      : isSessionAction
        ? hasVerifyingEvidence
        : hasVerifyingEvidence || hasCompletedEvidence;

    return {
      kind: verified ? 'verified_completed' : 'completed_unverified',
      severity: verified ? 'ok' : 'warning',
      isTerminal: true,
      isAnomaly: !verified,
      ...(evidencedSessionId ? { evidencedSessionId } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      attempts,
      ...(lastEntry?.reason ? { latestReason: lastEntry.reason } : {}),
      ...(verifiedAt !== undefined ? { verifiedAt } : {}),
      ...(finishedAt !== undefined ? { finishedAt } : {}),
    };
  }

  if (item.state === 'cancelled') {
    return {
      kind: 'cancelled',
      severity: 'info',
      isTerminal: true,
      isAnomaly: false,
      ...(evidencedSessionId ? { evidencedSessionId } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      attempts,
      ...(lastEntry?.reason ? { latestReason: lastEntry.reason } : {}),
      ...(verifiedAt !== undefined ? { verifiedAt } : {}),
      ...(finishedAt !== undefined ? { finishedAt } : {}),
    };
  }

  if (isReadonlyDiagnosed) {
    const repeated = attempts >= 2;
    return {
      kind: 'readonly_diagnosed',
      severity: repeated ? 'warning' : 'info',
      isTerminal: false,
      isAnomaly: repeated,
      ...(evidencedSessionId ? { evidencedSessionId } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      attempts,
      latestReason: 'readonly_diagnosis_ready',
      ...(verifiedAt !== undefined ? { verifiedAt } : {}),
    };
  }

  if (currentDelivery?.reason === 'not_delivered') {
    return {
      kind: 'not_delivered',
      severity: 'error',
      isTerminal: false,
      isAnomaly: true,
      ...(durationMs !== undefined ? { durationMs } : {}),
      attempts,
      latestReason: 'not_delivered',
      ...(verifiedAt !== undefined ? { verifiedAt } : {}),
    };
  }

  if (IN_PROGRESS_STATES.has(item.state)) {
    const repeated = attempts >= 2;
    return {
      kind: 'in_progress',
      severity: repeated ? 'warning' : 'info',
      isTerminal: false,
      isAnomaly: repeated,
      ...(evidencedSessionId ? { evidencedSessionId } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      attempts,
      ...(lastEntry?.reason ? { latestReason: lastEntry.reason } : {}),
      ...(verifiedAt !== undefined ? { verifiedAt } : {}),
    };
  }

  if (attempts >= 2) {
    return {
      kind: 'needs_attention_retry',
      severity: 'warning',
      isTerminal: false,
      isAnomaly: true,
      ...(evidencedSessionId ? { evidencedSessionId } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      attempts,
      ...(lastEntry?.reason ? { latestReason: lastEntry.reason } : {}),
      ...(verifiedAt !== undefined ? { verifiedAt } : {}),
    };
  }

  return {
    kind: 'none',
    severity: 'info',
    isTerminal: false,
    isAnomaly: false,
    ...(durationMs !== undefined ? { durationMs } : {}),
    attempts,
    ...(lastEntry?.reason ? { latestReason: lastEntry.reason } : {}),
    ...(verifiedAt !== undefined ? { verifiedAt } : {}),
  };
}

export function formatOutcomeDuration(
  durationMs: number | undefined,
): string | undefined {
  if (
    durationMs === undefined ||
    !Number.isFinite(durationMs) ||
    durationMs < 0
  ) {
    return undefined;
  }
  if (durationMs < 1000) {
    return '<1s';
  }
  const totalSeconds = Math.floor(durationMs / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  if (totalSeconds < 86_400) {
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3600);
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}
