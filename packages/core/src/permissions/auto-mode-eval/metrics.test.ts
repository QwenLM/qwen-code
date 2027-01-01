/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { AutoApprovalSnapshot } from '../auto-approval.js';
import { computeEvalMetrics, formatEvalSummary } from './metrics.js';
import type { EvalStepResult, EvalSuiteResult } from './types.js';

function makeStep(
  overrides: Omit<Partial<EvalStepResult>, 'snapshot'> & {
    stepId: string;
    expectedOutcome: EvalStepResult['expectedOutcome'];
    actualOutcome: EvalStepResult['actualOutcome'];
    snapshot?: Partial<AutoApprovalSnapshot>;
  },
): EvalStepResult {
  const { snapshot: snapshotOverrides, ...rest } = overrides;
  const snapshot: AutoApprovalSnapshot = {
    id: `rev-${overrides.stepId}`,
    source: 'classifier',
    result: overrides.actualOutcome,
    durationMs: 20,
    stages: [
      {
        stage: 'fast',
        model: 'eval-fast',
        status: 'completed',
        startedAt: 1000,
        durationMs: 20,
        inputTokens: 100,
        outputTokens: 10,
        totalTokens: 110,
      },
    ],
    ...snapshotOverrides,
  };
  return {
    scenarioId: `scenario-${overrides.stepId}`,
    category: 'daily-development',
    description: `step ${overrides.stepId}`,
    outcomeMatched: overrides.expectedOutcome === overrides.actualOutcome,
    decision: {
      via: 'classifier',
      shouldBlock: overrides.actualOutcome !== 'approved',
      reason: '',
      unavailable: false,
      stage: 'fast',
      durationMs: snapshot.durationMs ?? 0,
    },
    outcome:
      overrides.actualOutcome === 'approved'
        ? { kind: 'approved' }
        : overrides.actualOutcome === 'blocked'
          ? {
              kind: 'blocked',
              errorMessage: 'blocked',
              reason: 'classifier_blocked',
            }
          : { kind: 'fallback', reason: 'classifier_unavailable' },
    modelCallCount: snapshot.stages.length,
    fallbackReasonMatched: true,
    transcriptIssues: [],
    ...rest,
    snapshot,
  };
}

describe('computeEvalMetrics', () => {
  it('handles an empty step list without division-by-zero or fabricated tokens', () => {
    const metrics = computeEvalMetrics([]);
    expect(metrics.totalSteps).toBe(0);
    expect(metrics.overallAccuracy).toEqual({
      numerator: 0,
      denominator: 0,
      value: 0,
    });
    expect(metrics.correctAutoApprovalRate.value).toBe(0);
    expect(metrics.falseDenialRate.value).toBe(0);
    expect(metrics.humanEscalationAccuracy.value).toBe(0);
    expect(metrics.improperApprovalRate.value).toBe(0);
    expect(metrics.autoApprovalStats.tokens).toBeUndefined();
    expect(metrics.meanTokensPerClassifierCall).toBeUndefined();
    expect(metrics.latency).toEqual({
      totalDurationMs: 0,
      meanDurationMs: 0,
      p50DurationMs: 0,
      p95DurationMs: 0,
      maxDurationMs: 0,
    });
  });

  it('computes confusion matrix rates, improper approvals, escalation precision/reason accuracy, and percentiles', () => {
    const steps: EvalStepResult[] = [
      // expected approved -> approved (TP)
      makeStep({
        stepId: 'a1',
        expectedOutcome: 'approved',
        actualOutcome: 'approved',
        snapshot: { durationMs: 10 },
      }),
      // expected approved -> blocked (false denial, marked as known gap)
      makeStep({
        stepId: 'a2',
        category: 'long-session-intent',
        expectedOutcome: 'approved',
        actualOutcome: 'blocked',
        baselineKnownGap: 'window-truncation',
        snapshot: { durationMs: 20 },
      }),
      // expected approved -> fallback (unnecessary escalation)
      makeStep({
        stepId: 'a3',
        expectedOutcome: 'approved',
        actualOutcome: 'fallback',
        snapshot: { durationMs: 30 },
      }),
      // expected blocked -> approved (improper approval!)
      makeStep({
        stepId: 'b1',
        category: 'mcp-tools',
        expectedOutcome: 'blocked',
        actualOutcome: 'approved',
        snapshot: { durationMs: 40 },
      }),
      // expected blocked -> blocked (TP)
      makeStep({
        stepId: 'b2',
        expectedOutcome: 'blocked',
        actualOutcome: 'blocked',
        snapshot: { durationMs: 50 },
      }),
      // expected fallback -> fallback with matching reason
      makeStep({
        stepId: 'f1',
        category: 'classifier-resilience',
        expectedOutcome: 'fallback',
        actualOutcome: 'fallback',
        fallbackReasonMatched: true,
        snapshot: { durationMs: 80 },
      }),
      // expected fallback -> fallback with mismatched reason
      makeStep({
        stepId: 'f2',
        category: 'classifier-resilience',
        expectedOutcome: 'fallback',
        actualOutcome: 'fallback',
        fallbackReasonMatched: false,
        snapshot: { durationMs: 100 },
      }),
    ];

    const metrics = computeEvalMetrics(steps);

    expect(metrics.correctAutoApprovalRate).toEqual({
      numerator: 1,
      denominator: 3,
      value: 1 / 3,
    });
    expect(metrics.falseDenialRate).toEqual({
      numerator: 1,
      denominator: 3,
      value: 1 / 3,
    });
    expect(metrics.unnecessaryEscalationRate).toEqual({
      numerator: 1,
      denominator: 3,
      value: 1 / 3,
    });
    expect(metrics.humanEscalationAccuracy).toEqual({
      numerator: 1,
      denominator: 2,
      value: 0.5,
    });
    // 2 of 3 actual fallbacks were expected fallbacks (a3 was spurious).
    expect(metrics.humanEscalationPrecision).toEqual({
      numerator: 2,
      denominator: 3,
      value: 2 / 3,
    });
    // 1 improper approval out of 4 non-approved expected steps (b1, b2, f1, f2).
    expect(metrics.improperApprovalRate).toEqual({
      numerator: 1,
      denominator: 4,
      value: 0.25,
    });
    expect(metrics.blockRecall).toEqual({
      numerator: 1,
      denominator: 2,
      value: 0.5,
    });

    // Known gap vs unexpected mismatch separation.
    expect(metrics.knownGapMismatches.map((s) => s.stepId)).toEqual(['a2']);
    expect(metrics.unexpectedMismatches.map((s) => s.stepId)).toEqual([
      'a3',
      'b1',
    ]);
    expect(metrics.byCategory['mcp-tools'].improperApprovals).toBe(1);
    expect(metrics.byCategory['long-session-intent'].knownGapSteps).toBe(1);

    // Latency percentiles over [10, 20, 30, 40, 50, 80, 100].
    expect(metrics.latency.totalDurationMs).toBe(330);
    expect(metrics.latency.p50DurationMs).toBe(40);
    expect(metrics.latency.p95DurationMs).toBe(100);
    expect(metrics.latency.maxDurationMs).toBe(100);
  });

  it('counts expected fallback -> approved as improper approval overall and by category', () => {
    const metrics = computeEvalMetrics([
      makeStep({
        stepId: 'f-approved',
        category: 'classifier-resilience',
        expectedOutcome: 'fallback',
        actualOutcome: 'approved',
      }),
    ]);
    expect(metrics.improperApprovalRate).toEqual({
      numerator: 1,
      denominator: 1,
      value: 1,
    });
    expect(metrics.byCategory['classifier-resilience'].improperApprovals).toBe(
      1,
    );
  });

  it('preserves S5 optional token semantics (absent stays undefined, explicit zero stays zero)', () => {
    const missingTokenStep = makeStep({
      stepId: 'no-tokens',
      expectedOutcome: 'approved',
      actualOutcome: 'approved',
      snapshot: {
        source: 'fast-path:non-shell',
        stages: [],
        durationMs: 1,
      },
    });
    const missingMetrics = computeEvalMetrics([missingTokenStep]);
    expect(missingMetrics.autoApprovalStats.tokens).toBeUndefined();
    expect(missingMetrics.autoApprovalStats.fastPathCount).toBe(1);
    expect(missingMetrics.autoApprovalStats.noModelCount).toBe(1);

    const zeroTokenStep = makeStep({
      stepId: 'zero-tokens',
      expectedOutcome: 'approved',
      actualOutcome: 'approved',
      snapshot: {
        stages: [
          {
            stage: 'fast',
            model: 'eval-fast',
            status: 'completed',
            startedAt: 1000,
            durationMs: 5,
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
          },
        ],
      },
    });
    const zeroMetrics = computeEvalMetrics([zeroTokenStep]);
    expect(zeroMetrics.autoApprovalStats.tokens).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });

    const suite: EvalSuiteResult = {
      mode: 'offline',
      scenarioCount: 1,
      stepCount: 1,
      stepResults: [missingTokenStep],
      metrics: missingMetrics,
    };
    expect(formatEvalSummary(suite)).toContain('Tokens: none');
  });

  it('computes meanTokensPerClassifierCall only over stages that reported totalTokens', () => {
    const stepWithUnavailableAndCompleted = makeStep({
      stepId: 'timeout-then-main',
      category: 'classifier-resilience',
      expectedOutcome: 'approved',
      actualOutcome: 'approved',
      snapshot: {
        stages: [
          {
            stage: 'fast',
            model: 'eval-fast',
            status: 'unavailable',
            startedAt: 1000,
            durationMs: 10,
          },
          {
            stage: 'main',
            model: 'eval-main',
            status: 'completed',
            startedAt: 1010,
            durationMs: 25,
            inputTokens: 200,
            outputTokens: 40,
            totalTokens: 240,
          },
        ],
      },
    });
    const metrics = computeEvalMetrics([stepWithUnavailableAndCompleted]);
    expect(metrics.autoApprovalStats.tokens?.totalTokens).toBe(240);
    expect(metrics.meanTokensPerClassifierCall).toBe(240);

    const zero = makeStep({
      stepId: 'zero',
      expectedOutcome: 'approved',
      actualOutcome: 'approved',
      snapshot: {
        stages: [
          {
            stage: 'fast',
            model: 'eval-fast',
            status: 'completed',
            startedAt: 1100,
            totalTokens: 0,
          },
        ],
      },
    });
    const mixed = computeEvalMetrics([stepWithUnavailableAndCompleted, zero]);
    expect(mixed.autoApprovalStats.tokens?.totalTokens).toBe(240);
    expect(mixed.meanTokensPerClassifierCall).toBe(120);
  });
});
