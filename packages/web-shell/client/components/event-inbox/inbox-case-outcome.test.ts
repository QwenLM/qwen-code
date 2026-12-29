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
import { describe, expect, it } from 'vitest';
import {
  classifyInboxCaseOutcome,
  formatOutcomeDuration,
} from './inbox-case-outcome';

const baseDecision: DaemonInboxDecision = {
  id: 'dec-1',
  caseRevision: 3,
  settingsRevision: 1,
  action: 'dispatch_playbook',
  playbookId: 'fix_ci',
  targetSessionId: 'worker-1',
  reason: 'Investigate CI failure',
  expectedOutcome: 'Green checks',
};

function makeCase(overrides: Partial<DaemonInboxCase> = {}): DaemonInboxCase {
  return {
    id: 'case-1',
    workspaceId: 'ws-alpha',
    correlationKey: 'pr:42',
    title: 'CI failed on PR #42',
    summary: 'Unit test job failed.',
    eventRefs: [{ id: 'ev-1', version: 'v1' }],
    policyIds: ['pol-1'],
    state: 'awaiting_user',
    revision: 3,
    attempts: 0,
    createdAt: 10_000,
    updatedAt: 75_000,
    sessionId: 'source-session',
    decision: baseDecision,
    ...overrides,
  };
}

function entry(
  state: DaemonInboxCase['state'],
  reason: string,
  at: number,
  decisionId: string | undefined = baseDecision.id,
): DaemonInboxCaseDetail['history'][number] {
  return {
    at,
    state,
    reason,
    ...(decisionId !== undefined ? { decisionId } : {}),
  };
}

describe('classifyInboxCaseOutcome', () => {
  it('returns none for awaiting_user and deferred cases with fewer than 2 attempts', () => {
    for (const state of ['awaiting_user', 'deferred'] as const) {
      const outcome = classifyInboxCaseOutcome(
        makeCase({ state, attempts: 1 }),
        [entry(state, 'proposed', 20_000)],
      );
      expect(outcome).toMatchObject({
        kind: 'none',
        severity: 'info',
        isTerminal: false,
        isAnomaly: false,
        attempts: 1,
        durationMs: 65_000,
      });
      expect(outcome.evidencedSessionId).toBeUndefined();
    }
  });

  it('classifies non-anomalous in_progress states and only marks handler when accepted', () => {
    const dispatching = classifyInboxCaseOutcome(
      makeCase({
        state: 'dispatching',
        sessionId: 'worker-1',
        attempts: 1,
      }),
      [entry('dispatching', 'intent', 20_000)],
    );
    expect(dispatching).toMatchObject({
      kind: 'in_progress',
      severity: 'info',
      isTerminal: false,
      isAnomaly: false,
    });
    expect(dispatching.evidencedSessionId).toBeUndefined();

    for (const state of ['running', 'verifying'] as const) {
      const active = classifyInboxCaseOutcome(
        makeCase({ state, sessionId: 'worker-1', attempts: 1 }),
      );
      expect(active).toMatchObject({
        kind: 'in_progress',
        severity: 'info',
        isTerminal: false,
        isAnomaly: false,
        evidencedSessionId: 'worker-1',
      });
    }

    const sourceStillAttached = classifyInboxCaseOutcome(
      makeCase({ state: 'running', sessionId: 'source-session', attempts: 1 }),
    );
    expect(sourceStillAttached.evidencedSessionId).toBeUndefined();

    const archiving = classifyInboxCaseOutcome(
      makeCase({
        state: 'running',
        sessionId: 'worker-1',
        attempts: 1,
        decision: { ...baseDecision, action: 'archive_session' },
      }),
    );
    expect(archiving.evidencedSessionId).toBeUndefined();
  });

  it('classifies verified_completed for session actions with verifying history and proven handler', () => {
    for (const action of ['dispatch_playbook', 'resume_session'] as const) {
      const outcome = classifyInboxCaseOutcome(
        makeCase({
          state: 'completed',
          sessionId: 'worker-1',
          attempts: 1,
          decision: { ...baseDecision, action },
        }),
        [
          entry('dispatching', 'intent', 20_000),
          entry('running', 'receipt', 25_000),
          entry('verifying', 'verify', 60_000),
          entry('completed', 'completed', 75_000),
        ],
      );
      expect(outcome).toMatchObject({
        kind: 'verified_completed',
        severity: 'ok',
        isTerminal: true,
        isAnomaly: false,
        evidencedSessionId: 'worker-1',
        durationMs: 65_000,
        attempts: 1,
        verifiedAt: 60_000,
        finishedAt: 75_000,
      });
    }
  });

  it('classifies verified_completed for create_session with bound and verifying evidence', () => {
    const decision: DaemonInboxDecision = {
      id: 'dec-create',
      caseRevision: 2,
      settingsRevision: 1,
      action: 'create_session',
      reason: 'Create dedicated worker',
      expectedOutcome: 'Worker bound and verified',
    };
    const outcome = classifyInboxCaseOutcome(
      makeCase({
        state: 'completed',
        sessionId: 'created-worker',
        attempts: 1,
        decision,
      }),
      [
        entry('dispatching', 'intent', 20_000, decision.id),
        entry('pending', 'bound', 25_000, decision.id),
        entry('verifying', 'verify', 60_000, decision.id),
        entry('completed', 'completed', 75_000, decision.id),
      ],
    );
    expect(outcome).toMatchObject({
      kind: 'verified_completed',
      severity: 'ok',
      isTerminal: true,
      isAnomaly: false,
      evidencedSessionId: 'created-worker',
    });

    const withoutBound = classifyInboxCaseOutcome(
      makeCase({
        state: 'completed',
        sessionId: 'source-session',
        attempts: 1,
        decision,
      }),
      [
        entry('verifying', 'verify', 60_000, decision.id),
        entry('completed', 'completed', 75_000, decision.id),
      ],
    );
    expect(withoutBound.kind).toBe('verified_completed');
    expect(withoutBound.evidencedSessionId).toBeUndefined();
  });

  it('classifies non-session dismiss_event and complete_case completions as verified without verifying history', () => {
    for (const action of ['dismiss_event', 'complete_case'] as const) {
      const outcome = classifyInboxCaseOutcome(
        makeCase({
          state: 'completed',
          sessionId: 'source-session',
          attempts: 0,
          decision: {
            id: 'dec-close',
            caseRevision: 2,
            settingsRevision: 1,
            action,
            reason: 'Already resolved',
            expectedOutcome: 'Close case',
          },
        }),
      );
      expect(outcome).toMatchObject({
        kind: 'verified_completed',
        severity: 'ok',
        isTerminal: true,
        isAnomaly: false,
        attempts: 0,
      });
      expect(outcome.evidencedSessionId).toBeUndefined();
    }
  });

  it('classifies session actions completing without verifying step as completed_unverified anomaly', () => {
    for (const action of [
      'create_session',
      'dispatch_playbook',
      'resume_session',
    ] as const) {
      const decision: DaemonInboxDecision =
        action === 'create_session'
          ? {
              id: 'dec-1',
              caseRevision: 3,
              settingsRevision: 1,
              action,
              reason: 'Run fix',
              expectedOutcome: 'Fixed',
            }
          : { ...baseDecision, action };

      const withHistoryMissingVerify = classifyInboxCaseOutcome(
        makeCase({
          state: 'completed',
          sessionId: 'worker-1',
          attempts: 1,
          decision,
        }),
        [
          entry('running', 'receipt', 25_000),
          entry('completed', 'completed', 75_000),
        ],
      );
      expect(withHistoryMissingVerify).toMatchObject({
        kind: 'completed_unverified',
        severity: 'warning',
        isTerminal: true,
        isAnomaly: true,
      });

      const withoutHistory = classifyInboxCaseOutcome(
        makeCase({
          state: 'completed',
          sessionId: 'worker-1',
          attempts: 1,
          decision,
        }),
      );
      expect(withoutHistory).toMatchObject({
        kind: 'completed_unverified',
        severity: 'warning',
        isTerminal: true,
        isAnomaly: true,
      });
      expect(withoutHistory.evidencedSessionId).toBeUndefined();
    }
  });

  it('does not credit verifying or receipt entries belonging to a different decision', () => {
    const outcome = classifyInboxCaseOutcome(
      makeCase({
        state: 'completed',
        sessionId: 'worker-1',
        attempts: 1,
        decision: { ...baseDecision, id: 'dec-new' },
      }),
      [
        entry('running', 'receipt', 25_000, 'dec-old'),
        entry('verifying', 'verify', 50_000, 'dec-old'),
        entry('completed', 'completed', 75_000, 'dec-new'),
      ],
    );
    expect(outcome).toMatchObject({
      kind: 'completed_unverified',
      severity: 'warning',
      isTerminal: true,
      isAnomaly: true,
    });
    expect(outcome.evidencedSessionId).toBeUndefined();

    const priorUntaggedVerify = classifyInboxCaseOutcome(
      makeCase({
        state: 'completed',
        sessionId: 'worker-1',
        attempts: 1,
        decision: { ...baseDecision, id: 'dec-new' },
      }),
      [
        { at: 20_000, state: 'verifying', reason: 'verify' },
        entry('awaiting_user', 'proposed', 40_000, 'dec-new'),
        entry('completed', 'completed', 75_000, 'dec-new'),
      ],
    );
    expect(priorUntaggedVerify.kind).toBe('completed_unverified');
    expect(priorUntaggedVerify.verifiedAt).toBeUndefined();
  });

  it('classifies archive_session completed with verifying or completed evidence as verified without assigning handler', () => {
    const outcome = classifyInboxCaseOutcome(
      makeCase({
        state: 'completed',
        sessionId: 'worker-1',
        attempts: 1,
        decision: { ...baseDecision, action: 'archive_session' },
      }),
      [
        entry('running', 'receipt', 25_000),
        entry('verifying', 'verify', 50_000),
        entry('completed', 'completed', 75_000),
      ],
    );
    expect(outcome).toMatchObject({
      kind: 'verified_completed',
      severity: 'ok',
      isTerminal: true,
      isAnomaly: false,
    });
    expect(outcome.evidencedSessionId).toBeUndefined();
  });

  it('marks unresolved receipt_unknown as delivery_uncertain anomaly even when later cancelled or updated', () => {
    const awaitingUncertain = classifyInboxCaseOutcome(
      makeCase({ state: 'awaiting_user', sessionId: 'worker-1', attempts: 1 }),
      [
        entry('dispatching', 'intent', 20_000),
        entry('awaiting_user', 'receipt_unknown', 30_000),
        entry('awaiting_user', 'review_required', 40_000),
      ],
    );
    expect(awaitingUncertain).toMatchObject({
      kind: 'delivery_uncertain',
      severity: 'error',
      isTerminal: false,
      isAnomaly: true,
    });
    expect(awaitingUncertain.evidencedSessionId).toBeUndefined();

    const cancelledUncertain = classifyInboxCaseOutcome(
      makeCase({ state: 'cancelled', sessionId: 'worker-1', attempts: 1 }),
      [
        entry('awaiting_user', 'receipt_unknown', 30_000),
        entry('cancelled', 'cancel', 50_000),
      ],
    );
    expect(cancelledUncertain).toMatchObject({
      kind: 'delivery_uncertain',
      severity: 'error',
      isTerminal: true,
      isAnomaly: true,
      finishedAt: 75_000,
    });
    expect(cancelledUncertain.evidencedSessionId).toBeUndefined();

    const cancelledAfterIntent = classifyInboxCaseOutcome(
      makeCase({ state: 'cancelled', attempts: 1 }),
      [
        entry('dispatching', 'intent', 20_000),
        entry('cancelled', 'cancel', 50_000),
      ],
    );
    expect(cancelledAfterIntent).toMatchObject({
      kind: 'delivery_uncertain',
      severity: 'error',
      isTerminal: true,
      isAnomaly: true,
    });
  });

  it('clears delivery_uncertain once late_receipt, receipt, or not_delivered resolves it', () => {
    const cancelledLateReceipt = classifyInboxCaseOutcome(
      makeCase({ state: 'cancelled', attempts: 1 }),
      [
        entry('awaiting_user', 'receipt_unknown', 30_000),
        entry('cancelled', 'cancel', 50_000),
        entry('cancelled', 'late_receipt', 60_000),
      ],
    );
    expect(cancelledLateReceipt).toMatchObject({
      kind: 'cancelled',
      severity: 'info',
      isTerminal: true,
      isAnomaly: false,
    });

    const resolvedNotDelivered = classifyInboxCaseOutcome(
      makeCase({ state: 'awaiting_user', attempts: 1 }),
      [
        entry('awaiting_user', 'receipt_unknown', 30_000),
        entry('awaiting_user', 'not_delivered', 50_000),
      ],
    );
    expect(resolvedNotDelivered).toMatchObject({
      kind: 'not_delivered',
      severity: 'error',
      isTerminal: false,
      isAnomaly: true,
      latestReason: 'not_delivered',
    });
    expect(resolvedNotDelivered.evidencedSessionId).toBeUndefined();

    const resolvedAndCompleted = classifyInboxCaseOutcome(
      makeCase({ state: 'completed', sessionId: 'worker-1', attempts: 1 }),
      [
        entry('awaiting_user', 'receipt_unknown', 30_000),
        entry('running', 'receipt', 40_000),
        entry('verifying', 'verify', 60_000),
        entry('completed', 'completed', 75_000),
      ],
    );
    expect(resolvedAndCompleted).toMatchObject({
      kind: 'verified_completed',
      severity: 'ok',
      isTerminal: true,
      isAnomaly: false,
      evidencedSessionId: 'worker-1',
    });
  });

  it('resolves cancelled intent or receipt_unknown via dispatch_failed without delivery uncertainty', () => {
    const cancelledAfterIntent = classifyInboxCaseOutcome(
      makeCase({ state: 'cancelled', sessionId: 'worker-1', attempts: 1 }),
      [
        entry('dispatching', 'intent', 20_000),
        entry('cancelled', 'cancel', 50_000),
        entry('cancelled', 'dispatch_failed', 60_000),
      ],
    );
    expect(cancelledAfterIntent).toMatchObject({
      kind: 'dispatch_failed',
      severity: 'error',
      isTerminal: true,
      isAnomaly: true,
      latestReason: 'dispatch_failed',
      finishedAt: 75_000,
    });
    expect(cancelledAfterIntent.evidencedSessionId).toBeUndefined();

    const unknownThenFailed = classifyInboxCaseOutcome(
      makeCase({ state: 'awaiting_user', sessionId: 'worker-1', attempts: 1 }),
      [
        entry('dispatching', 'intent', 20_000),
        entry('awaiting_user', 'receipt_unknown', 30_000),
        entry('awaiting_user', 'dispatch_failed', 60_000),
      ],
    );
    expect(unknownThenFailed).toMatchObject({
      kind: 'dispatch_failed',
      severity: 'error',
      isTerminal: false,
      isAnomaly: true,
      latestReason: 'dispatch_failed',
    });
    expect(unknownThenFailed.evidencedSessionId).toBeUndefined();
  });

  it('ignores delivery evidence before a retry when there is no current decision', () => {
    const retriedFromFailure = classifyInboxCaseOutcome(
      makeCase({ state: 'pending', decision: undefined, attempts: 1 }),
      [
        entry('dispatching', 'intent', 20_000),
        entry('awaiting_user', 'receipt_unknown', 30_000),
        entry('awaiting_user', 'dispatch_failed', 40_000),
        entry('pending', 'retry', 50_000),
      ],
    );
    expect(retriedFromFailure).toMatchObject({
      kind: 'in_progress',
      severity: 'info',
      isAnomaly: false,
      latestReason: 'retry',
    });
    expect(retriedFromFailure.evidencedSessionId).toBeUndefined();

    const retriedFromNotDelivered = classifyInboxCaseOutcome(
      makeCase({ state: 'pending', decision: undefined, attempts: 1 }),
      [
        entry('dispatching', 'intent', 20_000),
        entry('awaiting_user', 'not_delivered', 30_000),
        entry('pending', 'retry', 50_000),
      ],
    );
    expect(retriedFromNotDelivered.kind).toBe('in_progress');
    expect(retriedFromNotDelivered.latestReason).toBe('retry');

    const retriedFromReceiptUnknown = classifyInboxCaseOutcome(
      makeCase({ state: 'pending', decision: undefined, attempts: 1 }),
      [
        entry('dispatching', 'intent', 20_000),
        entry('awaiting_user', 'receipt_unknown', 30_000),
        entry('pending', 'retry', 50_000),
      ],
    );
    expect(retriedFromReceiptUnknown).toMatchObject({
      kind: 'in_progress',
      severity: 'info',
      isAnomaly: false,
      latestReason: 'retry',
    });
    expect(retriedFromReceiptUnknown.evidencedSessionId).toBeUndefined();

    const cancelledAfterRetry = classifyInboxCaseOutcome(
      makeCase({ state: 'cancelled', decision: undefined, attempts: 1 }),
      [
        entry('dispatching', 'intent', 20_000),
        entry('awaiting_user', 'not_delivered', 30_000),
        entry('pending', 'retry', 50_000),
        entry('cancelled', 'cancel', 60_000, undefined),
      ],
    );
    expect(cancelledAfterRetry).toMatchObject({
      kind: 'cancelled',
      severity: 'info',
      isTerminal: true,
      isAnomaly: false,
    });
  });

  it('scopes unresolved receipt_unknown checks to the current decision window', () => {
    const decision = {
      ...baseDecision,
      id: 'dec-2',
      targetSessionId: 'worker-2',
    };
    const oldUnknown = [
      entry('dispatching', 'intent', 20_000, 'dec-1'),
      entry('awaiting_user', 'receipt_unknown', 30_000, 'dec-1'),
      entry('pending', 'retry', 40_000, undefined),
    ];

    const proposedNewDecision = classifyInboxCaseOutcome(
      makeCase({ state: 'awaiting_user', decision, attempts: 1 }),
      oldUnknown,
    );
    expect(proposedNewDecision).toMatchObject({
      kind: 'none',
      isAnomaly: false,
    });

    const runningAfterRetry = classifyInboxCaseOutcome(
      makeCase({
        state: 'running',
        sessionId: 'worker-2',
        decision,
        attempts: 1,
      }),
      [
        ...oldUnknown,
        entry('dispatching', 'intent', 50_000, 'dec-2'),
        entry('running', 'receipt', 60_000, 'dec-2'),
      ],
    );
    expect(runningAfterRetry).toMatchObject({
      kind: 'in_progress',
      severity: 'info',
      isAnomaly: false,
      evidencedSessionId: 'worker-2',
    });

    const failedNewDecision = classifyInboxCaseOutcome(
      makeCase({ state: 'awaiting_user', decision, attempts: 1 }),
      [
        ...oldUnknown,
        entry('dispatching', 'intent', 50_000, 'dec-2'),
        entry('awaiting_user', 'not_delivered', 60_000, 'dec-2'),
      ],
    );
    expect(failedNewDecision).toMatchObject({
      kind: 'not_delivered',
      severity: 'error',
      isAnomaly: true,
      latestReason: 'not_delivered',
    });

    const completedNewDecision = classifyInboxCaseOutcome(
      makeCase({
        state: 'completed',
        sessionId: 'worker-2',
        decision,
        attempts: 1,
      }),
      [
        ...oldUnknown,
        entry('dispatching', 'intent', 50_000, 'dec-2'),
        entry('running', 'receipt', 60_000, 'dec-2'),
        entry('verifying', 'verify', 70_000, 'dec-2'),
        entry('completed', 'completed', 80_000, 'dec-2'),
      ],
    );
    expect(completedNewDecision).toMatchObject({
      kind: 'verified_completed',
      severity: 'ok',
      isAnomaly: false,
      evidencedSessionId: 'worker-2',
    });
  });

  it('stops previous delivery lookups when a new event clears the old plan', () => {
    const notDelivered = [
      entry('dispatching', 'intent', 20_000),
      entry('awaiting_user', 'not_delivered', 30_000),
    ];
    const afterEvidence = classifyInboxCaseOutcome(
      makeCase({ state: 'pending', decision: undefined, attempts: 1 }),
      [...notDelivered, entry('pending', 'evidence', 40_000)],
    );
    expect(afterEvidence).toMatchObject({
      kind: 'in_progress',
      severity: 'info',
      isAnomaly: false,
      latestReason: 'evidence',
    });

    const afterReady = classifyInboxCaseOutcome(
      makeCase({ state: 'awaiting_user', decision: undefined, attempts: 1 }),
      [...notDelivered, entry('awaiting_user', 'pr_ready_to_merge', 40_000)],
    );
    expect(afterReady.kind).toBe('none');
    expect(afterReady.isAnomaly).toBe(false);

    const afterRedirect = classifyInboxCaseOutcome(
      makeCase({ state: 'pending', decision: undefined, attempts: 1 }),
      [...notDelivered, entry('pending', 'redirect', 40_000)],
    );
    expect(afterRedirect).toMatchObject({
      kind: 'in_progress',
      severity: 'info',
      isAnomaly: false,
      latestReason: 'redirect',
    });

    const afterMerged = classifyInboxCaseOutcome(
      makeCase({ state: 'awaiting_user', decision: undefined, attempts: 1 }),
      [
        entry('dispatching', 'intent', 20_000),
        entry('awaiting_user', 'dispatch_failed', 30_000),
        entry('awaiting_user', 'pr_merged_cleanup', 40_000),
      ],
    );
    expect(afterMerged.kind).toBe('none');
    expect(afterMerged.isAnomaly).toBe(false);

    const unresolvedAfterEvent = classifyInboxCaseOutcome(
      makeCase({ state: 'awaiting_user', decision: undefined, attempts: 1 }),
      [
        entry('dispatching', 'intent', 20_000),
        entry('awaiting_user', 'receipt_unknown', 30_000),
        entry('awaiting_user', 'pr_ready_to_merge', 40_000),
      ],
    );
    expect(unresolvedAfterEvent.kind).toBe('delivery_uncertain');
    expect(unresolvedAfterEvent.isAnomaly).toBe(true);
  });

  it('classifies readonly_diagnosis_ready as readonly_diagnosed with strict receipt proof for handler', () => {
    const diagnosed = classifyInboxCaseOutcome(
      makeCase({
        state: 'awaiting_user',
        sessionId: 'diag-worker',
        attempts: 1,
        decision: undefined,
      }),
      [
        entry('dispatching', 'intent', 20_000, 'dec-diag'),
        entry('running', 'receipt', 25_000, 'dec-diag'),
        entry('verifying', 'verify', 55_000, 'dec-diag'),
        entry('awaiting_user', 'readonly_diagnosis_ready', 75_000, 'dec-diag'),
      ],
    );
    expect(diagnosed).toMatchObject({
      kind: 'readonly_diagnosed',
      severity: 'info',
      isTerminal: false,
      isAnomaly: false,
      evidencedSessionId: 'diag-worker',
      latestReason: 'readonly_diagnosis_ready',
    });

    const diagnosedWithoutReceipt = classifyInboxCaseOutcome(
      makeCase({
        state: 'awaiting_user',
        sessionId: 'source-session',
        attempts: 1,
        decision: undefined,
      }),
      [entry('awaiting_user', 'readonly_diagnosis_ready', 75_000, 'dec-diag')],
    );
    expect(diagnosedWithoutReceipt.kind).toBe('readonly_diagnosed');
    expect(diagnosedWithoutReceipt.evidencedSessionId).toBeUndefined();

    const diagnosedAfterRedirect = classifyInboxCaseOutcome(
      makeCase({
        state: 'awaiting_user',
        sessionId: 'redirected-session',
        attempts: 1,
        decision: undefined,
      }),
      [
        entry('running', 'receipt', 25_000, 'dec-diag'),
        entry('pending', 'redirect', 40_000, 'dec-diag'),
        entry('awaiting_user', 'readonly_diagnosis_ready', 75_000, 'dec-diag'),
      ],
    );
    expect(diagnosedAfterRedirect.evidencedSessionId).toBeUndefined();

    const diagnosedFromOtherDecision = classifyInboxCaseOutcome(
      makeCase({
        state: 'awaiting_user',
        sessionId: 'other-worker',
        attempts: 1,
        decision: undefined,
      }),
      [
        entry('dispatching', 'intent', 20_000, 'dec-other'),
        entry('running', 'receipt', 25_000, 'dec-other'),
        entry('awaiting_user', 'readonly_diagnosis_ready', 75_000, 'dec-diag'),
      ],
    );
    expect(diagnosedFromOtherDecision.kind).toBe('readonly_diagnosed');
    expect(diagnosedFromOtherDecision.evidencedSessionId).toBeUndefined();
  });

  it('flags repeated attempts >= 2 as anomalies on waiting and in-progress cases but not verified_completed', () => {
    const retryAwaiting = classifyInboxCaseOutcome(
      makeCase({ state: 'awaiting_user', attempts: 2 }),
    );
    expect(retryAwaiting).toMatchObject({
      kind: 'needs_attention_retry',
      severity: 'warning',
      isTerminal: false,
      isAnomaly: true,
      attempts: 2,
    });

    const retryDeferred = classifyInboxCaseOutcome(
      makeCase({ state: 'deferred', attempts: 3 }),
    );
    expect(retryDeferred).toMatchObject({
      kind: 'needs_attention_retry',
      severity: 'warning',
      isTerminal: false,
      isAnomaly: true,
      attempts: 3,
    });

    const retryRunning = classifyInboxCaseOutcome(
      makeCase({ state: 'running', sessionId: 'worker-1', attempts: 2 }),
    );
    expect(retryRunning).toMatchObject({
      kind: 'in_progress',
      severity: 'warning',
      isTerminal: false,
      isAnomaly: true,
      evidencedSessionId: 'worker-1',
      attempts: 2,
    });

    const retriedThenVerified = classifyInboxCaseOutcome(
      makeCase({ state: 'completed', sessionId: 'worker-1', attempts: 3 }),
      [
        entry('running', 'receipt', 25_000),
        entry('verifying', 'verify', 60_000),
        entry('completed', 'completed', 75_000),
      ],
    );
    expect(retriedThenVerified).toMatchObject({
      kind: 'verified_completed',
      severity: 'ok',
      isTerminal: true,
      isAnomaly: false,
      attempts: 3,
    });
  });

  it('handles skewed timestamps, negative attempts, and blank session ids defensively', () => {
    const skewed = classifyInboxCaseOutcome(
      makeCase({
        state: 'cancelled',
        createdAt: 50_000,
        updatedAt: 10_000,
        attempts: -2,
        sessionId: '   ',
      }),
    );
    expect(skewed.kind).toBe('cancelled');
    expect(skewed.durationMs).toBeUndefined();
    expect(skewed.attempts).toBe(0);
    expect(skewed.evidencedSessionId).toBeUndefined();
  });
});

describe('formatOutcomeDuration', () => {
  it('formats durations cleanly across units and rejects invalid values', () => {
    expect(formatOutcomeDuration(undefined)).toBeUndefined();
    expect(formatOutcomeDuration(Number.NaN)).toBeUndefined();
    expect(formatOutcomeDuration(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(formatOutcomeDuration(-1)).toBeUndefined();
    expect(formatOutcomeDuration(0)).toBe('<1s');
    expect(formatOutcomeDuration(999)).toBe('<1s');
    expect(formatOutcomeDuration(1_000)).toBe('1s');
    expect(formatOutcomeDuration(59_999)).toBe('59s');
    expect(formatOutcomeDuration(60_000)).toBe('1m');
    expect(formatOutcomeDuration(125_000)).toBe('2m 5s');
    expect(formatOutcomeDuration(3_600_000)).toBe('1h');
    expect(formatOutcomeDuration(5_400_000)).toBe('1h 30m');
    expect(formatOutcomeDuration(86_400_000)).toBe('1d');
    expect(formatOutcomeDuration(97_200_000)).toBe('1d 3h');
  });
});
