/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_INBOX_AUTONOMY_THRESHOLDS,
  INBOX_AUTONOMY_LEVELS,
  optimizeInboxAutonomy,
  selectInboxAutonomyCandidate,
  type InboxAutonomyCandidate,
  type InboxAutonomyLevel,
  type InboxAutonomySample,
} from './autonomy-optimizer.js';
import {
  BASE_TIME,
  DAY_MS,
  WINDOW,
  baseInput,
  makeCandidate,
  verifiedSample,
  verifiedSamples,
} from './autonomy-optimizer.test-helper.js';

describe('optimizeInboxAutonomy', () => {
  it('promotes at most one level per evaluation across observe -> recommend -> assisted -> autonomous', () => {
    expect(INBOX_AUTONOMY_LEVELS).toEqual([
      'observe',
      'recommend',
      'assisted',
      'autonomous',
    ]);

    const cases: Array<[InboxAutonomyLevel, InboxAutonomyLevel]> = [
      ['observe', 'recommend'],
      ['recommend', 'assisted'],
      ['assisted', 'autonomous'],
    ];

    for (const [currentLevel, expectedNext] of cases) {
      const result = optimizeInboxAutonomy(
        baseInput({ currentLevel, hardCeiling: 'autonomous' }),
      );
      expect(result).toMatchObject({
        routineId: 'pr-maintenance',
        grantsAuthority: false,
        currentLevel,
        hardCeiling: 'autonomous',
        nextLevel: expectedNext,
        change: 'raise',
        rollback: false,
        confidence: 1,
        reason: 'promotion_ready',
        reasonCodes: ['promotion_ready'],
      });
      expect(result.explanation.length).toBeGreaterThan(0);
      expect(result.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it('strictly obeys hardCeiling and immediately clamps levels above ceiling', () => {
    const atCeiling = optimizeInboxAutonomy(
      baseInput({ currentLevel: 'assisted', hardCeiling: 'assisted' }),
    );
    expect(atCeiling).toMatchObject({
      grantsAuthority: false,
      nextLevel: 'assisted',
      change: 'hold',
      rollback: false,
      reason: 'at_hard_ceiling',
      reasonCodes: ['at_hard_ceiling'],
    });

    const aboveCeiling = optimizeInboxAutonomy(
      baseInput({ currentLevel: 'autonomous', hardCeiling: 'recommend' }),
    );
    expect(aboveCeiling).toMatchObject({
      nextLevel: 'recommend',
      change: 'lower',
      rollback: true,
      reason: 'hard_ceiling',
      reasonCodes: ['hard_ceiling'],
    });

    const aboveCeilingWithFailure = optimizeInboxAutonomy(
      baseInput({
        currentLevel: 'autonomous',
        hardCeiling: 'recommend',
        samples: [
          ...verifiedSamples(4),
          verifiedSample(5, { outcome: 'failure' }),
        ],
      }),
    );
    expect(aboveCeilingWithFailure).toMatchObject({
      nextLevel: 'observe',
      change: 'lower',
      rollback: true,
      reason: 'hard_ceiling',
    });
    expect(aboveCeilingWithFailure.reasonCodes).toContain('failure');
  });

  it('distinguishes verified success from dispatch-only, unverified, and stale verification', () => {
    const dispatched = optimizeInboxAutonomy(
      baseInput({
        samples: verifiedSamples(5, {
          outcome: 'dispatched',
          verification: 'verified',
        }),
      }),
    );
    expect(dispatched).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      rollback: false,
      confidence: 0,
      reason: 'dispatch_not_verified',
    });
    expect(dispatched.metrics).toMatchObject({
      verifiedSuccessCount: 0,
      dispatchOnlyCount: 5,
    });

    const unverified = optimizeInboxAutonomy(
      baseInput({
        samples: verifiedSamples(5, {
          outcome: 'success',
          verification: 'unverified',
        }),
      }),
    );
    expect(unverified).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      rollback: false,
      confidence: 0,
      reason: 'unverified_success',
    });
    expect(unverified.metrics).toMatchObject({
      verifiedSuccessCount: 0,
      unverifiedSuccessCount: 5,
    });

    const explicitStale = optimizeInboxAutonomy(
      baseInput({
        samples: verifiedSamples(5, {
          outcome: 'success',
          verification: 'stale',
        }),
      }),
    );
    expect(explicitStale).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      rollback: false,
      reason: 'stale_verification',
    });

    const headMismatch = optimizeInboxAutonomy(
      baseInput({
        samples: [
          ...verifiedSamples(4),
          verifiedSample(5, {
            verifiedHead: 'sha-old',
            currentHead: 'sha-new',
          }),
        ],
      }),
    );
    expect(headMismatch).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      rollback: false,
      reason: 'stale_verification',
    });
    expect(headMismatch.metrics).toMatchObject({
      verifiedSuccessCount: 4,
      staleVerificationCount: 1,
    });

    const missingVerifiedHead = optimizeInboxAutonomy(
      baseInput({
        samples: [
          ...verifiedSamples(4),
          verifiedSample(5, {
            verifiedHead: undefined,
            currentHead: 'sha-new',
          }),
        ],
      }),
    );
    expect(missingVerifiedHead.nextLevel).toBe('recommend');
    expect(missingVerifiedHead.reasonCodes).toContain('stale_verification');

    const blankId = optimizeInboxAutonomy(
      baseInput({
        samples: [...verifiedSamples(4), verifiedSample(5, { id: '   ' })],
      }),
    );
    expect(blankId.nextLevel).toBe('recommend');
    expect(blankId.reasonCodes).toContain('unverified_success');
  });

  it('blocks promotion on insufficient samples, low success rate, conflicting feedback, and recent degradation', () => {
    const insufficient = optimizeInboxAutonomy(
      baseInput({ samples: verifiedSamples(3) }),
    );
    expect(insufficient).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      rollback: false,
      confidence: 0.6,
      reason: 'insufficient_samples',
    });

    // Zero or invalid threshold overrides must never permit zero-sample promotion.
    const zeroThresholdAttempt = optimizeInboxAutonomy(
      baseInput({
        samples: [],
        thresholds: {
          minSamples: 0,
          minVerifiedSuccesses: 0,
          minSuccessRate: 0,
        },
      }),
    );
    expect(zeroThresholdAttempt).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      rollback: false,
      confidence: 0,
      reason: 'insufficient_samples',
    });

    // 4 verified + 1 unknown = 80% meets default minSuccessRate and promotes cleanly.
    const fourOfFive = optimizeInboxAutonomy(
      baseInput({
        samples: [
          ...verifiedSamples(4),
          verifiedSample(5, {
            outcome: 'unknown',
            verification: 'unverified',
            feedback: 'unknown',
          }),
        ],
      }),
    );
    expect(fourOfFive).toMatchObject({
      nextLevel: 'assisted',
      change: 'raise',
      rollback: false,
      confidence: 0.8,
      reason: 'promotion_ready',
    });

    // 5 verified + 5 unknown = 50% < 80% fails on low_success_rate.
    const lowRate = optimizeInboxAutonomy(
      baseInput({
        samples: [
          ...verifiedSamples(5),
          ...Array.from({ length: 5 }, (_, i) =>
            verifiedSample(i + 6, {
              outcome: 'unknown',
              verification: 'unverified',
              feedback: 'unknown',
            }),
          ),
        ],
      }),
    );
    expect(lowRate).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      rollback: false,
      confidence: 0.5,
      reason: 'low_success_rate',
    });

    // Explicit conflict feedback blocks promotion without false rollback.
    const explicitConflict = optimizeInboxAutonomy(
      baseInput({
        samples: [
          ...verifiedSamples(4),
          verifiedSample(5, { feedback: 'conflict' }),
        ],
      }),
    );
    expect(explicitConflict).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      rollback: false,
      confidence: 0.8,
      metrics: { verifiedSuccessCount: 4 },
    });
    expect(explicitConflict.reasonCodes).toContain('conflicting_feedback');

    // Mixed agree + disagree across samples is also conflicting feedback.
    const mixedFeedback = optimizeInboxAutonomy(
      baseInput({
        samples: [
          ...verifiedSamples(4, { feedback: 'agree' }),
          verifiedSample(5, { feedback: 'disagree' }),
        ],
      }),
    );
    expect(mixedFeedback).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      rollback: false,
      confidence: 0.8,
      metrics: { verifiedSuccessCount: 4 },
    });
    expect(mixedFeedback.reasonCodes).toContain('conflicting_feedback');
    expect(mixedFeedback.reasonCodes).toContain('negative_feedback');

    // Earlier healthy streak + recent drop in verified rate triggers recent_degradation.
    const rateDegradation = optimizeInboxAutonomy(
      baseInput({
        samples: [
          ...Array.from({ length: 8 }, (_, i) =>
            verifiedSample(i + 1, {
              recordedAt: BASE_TIME - (20 - i) * DAY_MS,
            }),
          ),
          verifiedSample(9, {
            recordedAt: BASE_TIME - 2 * DAY_MS,
            outcome: 'unknown',
            verification: 'unverified',
            feedback: 'unknown',
          }),
          verifiedSample(10, {
            recordedAt: BASE_TIME - 1 * DAY_MS,
            outcome: 'unknown',
            verification: 'unverified',
            feedback: 'unknown',
          }),
        ],
      }),
    );
    expect(rateDegradation).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      rollback: false,
      reason: 'recent_degradation',
    });
    expect(rateDegradation.metrics.verifiedSuccessRate).toBe(0.8);
    expect(rateDegradation.metrics.recentVerifiedSuccessRate).toBe(0);

    // Recent retries block promotion with recent_degradation + multiple_attempts.
    const retried = optimizeInboxAutonomy(
      baseInput({
        samples: [...verifiedSamples(4), verifiedSample(5, { attempts: 2 })],
      }),
    );
    expect(retried).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      rollback: false,
    });
    expect(retried.reasonCodes).toContain('recent_degradation');
    expect(retried.reasonCodes).toContain('multiple_attempts');

    const retrySample = {
      ...verifiedSample(6, { attempts: 2 }),
      recordedAt: BASE_TIME - 10 * DAY_MS,
    };
    const oldRetry = optimizeInboxAutonomy(
      baseInput({
        currentLevel: 'assisted',
        samples: [...verifiedSamples(5), retrySample],
      }),
    );
    expect([oldRetry.nextLevel, oldRetry.change]).toEqual(['assisted', 'hold']);
    expect(oldRetry.metrics.retryCount).toBe(1);
    expect(oldRetry.reasonCodes).toContain('multiple_attempts');
    expect(oldRetry.reasonCodes).not.toContain('recent_degradation');
  });

  it.each<{
    name: string;
    patch: Partial<InboxAutonomySample>;
    expectedReason: string;
    expectedVerifiedFailureCount: number;
  }>([
    {
      name: 'verified failure',
      patch: { outcome: 'failure', verification: 'verified' },
      expectedReason: 'failure',
      expectedVerifiedFailureCount: 1,
    },
    {
      name: 'unverified failure',
      patch: { outcome: 'failure', verification: 'unverified' },
      expectedReason: 'failure',
      expectedVerifiedFailureCount: 0,
    },
    {
      name: 'recorded rollback even on verified success',
      patch: { outcome: 'success', verification: 'verified', rolledBack: true },
      expectedReason: 'rollback',
      expectedVerifiedFailureCount: 0,
    },
    {
      name: 'human takeover',
      patch: { humanIntervention: 'takeover' },
      expectedReason: 'human_intervention',
      expectedVerifiedFailureCount: 0,
    },
    {
      name: 'human correction',
      patch: { humanIntervention: 'correction' },
      expectedReason: 'human_intervention',
      expectedVerifiedFailureCount: 0,
    },
    {
      name: 'duplicate dispatch',
      patch: { duplicateDispatches: 1 },
      expectedReason: 'duplicate_dispatch',
      expectedVerifiedFailureCount: 0,
    },
  ])(
    'immediately demotes or flags rollback on $name (including at observe floor)',
    ({ patch, expectedReason, expectedVerifiedFailureCount }) => {
      const samples = [...verifiedSamples(4), verifiedSample(5, patch)];

      const demoted = optimizeInboxAutonomy(
        baseInput({
          currentLevel: 'assisted',
          hardCeiling: 'autonomous',
          samples,
        }),
      );
      expect(demoted).toMatchObject({
        nextLevel: 'recommend',
        change: 'lower',
        rollback: true,
        reason: expectedReason,
      });
      expect(demoted.metrics.verifiedSuccessCount).toBe(4);
      expect(demoted.metrics.verifiedFailureCount).toBe(
        expectedVerifiedFailureCount,
      );

      // Even at observe (cannot go lower), rollback MUST still be flagged true.
      const atFloor = optimizeInboxAutonomy(
        baseInput({
          currentLevel: 'observe',
          hardCeiling: 'autonomous',
          samples,
        }),
      );
      expect(atFloor).toMatchObject({
        nextLevel: 'observe',
        change: 'hold',
        rollback: true,
        reason: expectedReason,
      });
    },
  );

  it('prevents sample-count inflation via replay duplicates and flags contradictory duplicate IDs', () => {
    const repeatedSame = optimizeInboxAutonomy(
      baseInput({
        samples: Array.from({ length: 5 }, () => verifiedSample(1)),
      }),
    );
    expect(repeatedSame).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      rollback: false,
      reason: 'insufficient_samples',
    });
    expect(repeatedSame.metrics.sampleCount).toBe(1);
    expect(repeatedSame.metrics.verifiedSuccessCount).toBe(1);

    const contradictorySameId = optimizeInboxAutonomy(
      baseInput({
        currentLevel: 'assisted',
        samples: [
          ...verifiedSamples(4),
          verifiedSample(5, { outcome: 'success', verification: 'verified' }),
          verifiedSample(5, { outcome: 'failure', verification: 'verified' }),
        ],
      }),
    );
    expect(contradictorySameId).toMatchObject({
      nextLevel: 'recommend',
      change: 'lower',
      rollback: true,
    });
    expect(contradictorySameId.metrics.sampleCount).toBe(5);
    expect(contradictorySameId.metrics.verifiedSuccessCount).toBe(4);
    expect(contradictorySameId.metrics.failureCount).toBe(1);
    expect(contradictorySameId.reasonCodes).toContain('failure');
    expect(contradictorySameId.reasonCodes).toContain('conflicting_feedback');
  });

  it('is deterministic, replayable, order-independent, window/routine-scoped, and pure', () => {
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('Date.now must not be called');
    });
    try {
      const samples = verifiedSamples(5);
      const frozenSamples = Object.freeze(
        samples.map((sample) => Object.freeze(sample)),
      );
      const frozenInput = Object.freeze(baseInput({ samples: frozenSamples }));
      const baseline = optimizeInboxAutonomy(frozenInput);
      expect(optimizeInboxAutonomy(baseInput({ now: undefined }))).toEqual(
        baseline,
      );
      const defaultNowSelection = selectInboxAutonomyCandidate({
        routineId: 'pr-maintenance',
        authority: { hardCeiling: 'autonomous' },
        sampleWindow: WINDOW,
        candidates: [makeCandidate('cand-a')],
      });
      expect(defaultNowSelection.selected?.candidateId).toBe('cand-a');

      const reorderedWithNoise = optimizeInboxAutonomy(
        baseInput({
          samples: [
            verifiedSample(99, {
              routineId: 'other-routine',
              outcome: 'failure',
            }),
            verifiedSample(98, {
              recordedAt: WINDOW.startAt - 1,
              outcome: 'failure',
            }),
            verifiedSample(97, {
              recordedAt: WINDOW.endAt + 1,
              outcome: 'failure',
            }),
            ...samples.slice().reverse(),
            samples[0]!,
          ],
        }),
      );

      expect(reorderedWithNoise).toEqual(baseline);

      const changedLevel = optimizeInboxAutonomy(
        baseInput({ currentLevel: 'observe' }),
      );
      expect(changedLevel.fingerprint).not.toBe(baseline.fingerprint);

      // Cost alone never alters autonomy level decisions.
      const expensive = optimizeInboxAutonomy(
        baseInput({ samples: verifiedSamples(5, { cost: 99.5 }) }),
      );
      const cheap = optimizeInboxAutonomy(
        baseInput({ samples: verifiedSamples(5, { cost: 0 }) }),
      );
      expect(expensive.nextLevel).toBe('assisted');
      expect(cheap.nextLevel).toBe('assisted');
      expect(expensive.metrics.averageCost).toBe(99.5);
      expect(cheap.metrics.averageCost).toBe(0);

      const unknownCost = optimizeInboxAutonomy(
        baseInput({ samples: verifiedSamples(5, { cost: undefined }) }),
      );
      expect(unknownCost.metrics.averageCost).toBeNull();

      const partialCost = optimizeInboxAutonomy(
        baseInput({
          samples: [
            verifiedSample(1, { cost: 0.2 }),
            verifiedSample(2, { cost: 0.2 }),
            verifiedSample(3, { cost: undefined }),
            verifiedSample(4, { cost: undefined }),
            verifiedSample(5, { cost: undefined }),
          ],
        }),
      );
      expect(partialCost.metrics.averageCost).toBe(0.2);
      expect(partialCost.metrics.totalCost).toBe(0.4);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('rejects malformed control parameters fail-closed', () => {
    expect(() =>
      optimizeInboxAutonomy(baseInput({ routineId: '   ' })),
    ).toThrow(RangeError);
    expect(() =>
      optimizeInboxAutonomy(
        baseInput({
          currentLevel: 'invalid' as InboxAutonomyLevel,
        }),
      ),
    ).toThrow(RangeError);
    expect(() =>
      optimizeInboxAutonomy(
        baseInput({
          hardCeiling: 'invalid' as InboxAutonomyLevel,
        }),
      ),
    ).toThrow(RangeError);
    expect(() =>
      optimizeInboxAutonomy(
        baseInput({
          sampleWindow: { startAt: BASE_TIME, endAt: BASE_TIME - 1 },
        }),
      ),
    ).toThrow(RangeError);
    expect(() => optimizeInboxAutonomy(baseInput({ now: Number.NaN }))).toThrow(
      RangeError,
    );
    expect(DEFAULT_INBOX_AUTONOMY_THRESHOLDS).toEqual({
      minSamples: 5,
      minVerifiedSuccesses: 4,
      minSuccessRate: 0.8,
      recentWindowMs: 7 * DAY_MS,
      maxRecentNegativeSamples: 0,
    });
  });
});

describe('selectInboxAutonomyCandidate', () => {
  it('uses cost strictly as a tie-breaker among equal-quality candidates (by per-run average cost)', () => {
    const highCost = makeCandidate('high-cap', {
      samples: verifiedSamples(5, { cost: 0.5 }),
    });
    const lowCostMoreRuns = makeCandidate('flash', {
      // More samples -> higher totalCost (0.8 vs 2.5 here, or test 8 * 0.2 = 1.6 vs 5 * 0.3 = 1.5)
      samples: verifiedSamples(8, { cost: 0.2 }),
    });
    const mediumCostFewerRuns = makeCandidate('mid', {
      samples: verifiedSamples(5, { cost: 0.3 }),
    });

    const selection = selectInboxAutonomyCandidate({
      routineId: 'pr-maintenance',
      authority: {
        hardCeiling: 'assisted',
        allowedWorkspaces: ['ws-main'],
        allowedModelPoolIds: ['pool-approved'],
        allowedPermissions: ['pr:comment'],
      },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      candidates: [highCost, mediumCostFewerRuns, lowCostMoreRuns],
    });

    expect(selection).toMatchObject({
      grantsAuthority: false,
      hardCeiling: 'assisted',
      selectionReason: 'cost_tie_breaker',
      costTieBreakApplied: true,
    });
    // flash has averageCost 0.2 (totalCost 1.6) < mid averageCost 0.3 (totalCost 1.5)
    expect(selection.selected?.candidateId).toBe('flash');
    expect(selection.selected?.workspaceId).toBe('ws-main');
    expect(selection.selected?.modelPoolId).toBe('pool-approved');
    expect(selection.selected?.effectiveCost).toBe(0.2);
    expect(selection.selected?.recommendation.metrics.sampleCount).toBe(8);
    expect(selection.selected?.recommendation.metrics.totalCost).toBe(1.6);
    expect(selection.selected?.recommendation.nextLevel).toBe('assisted');
    expect(selection.candidates.map((c) => c.candidateId)).toEqual([
      'flash',
      'mid',
      'high-cap',
    ]);
    const obsCosts = [0.1, 0.1, 0.1, 0.1, 0.1, 0.2];
    const rational = selectInboxAutonomyCandidate({
      routineId: 'pr-maintenance',
      authority: { hardCeiling: 'autonomous' },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      candidates: [
        makeCandidate('a-obs', {
          samples: obsCosts.map((cost, i) => verifiedSample(i + 1, { cost })),
        }),
        makeCandidate('z-est', {
          estimatedCostPerRun: 0.11666666666666665,
          samples: verifiedSamples(6, { cost: undefined }),
        }),
      ],
    });
    expect(rational.selected?.candidateId).toBe('z-est');
    expect(rational.selectionReason).toBe('cost_tie_breaker');
  });

  it('never sacrifices quality to save money across rate, verification, rollback, retries, or confidence', () => {
    const scenarios: Array<{
      name: string;
      better: InboxAutonomyCandidate;
      cheaperWorse: InboxAutonomyCandidate;
    }> = [
      {
        name: 'higher verified success rate vs 10x cheaper',
        better: makeCandidate('quality-a', {
          samples: verifiedSamples(5, { cost: 1.0 }),
        }),
        cheaperWorse: makeCandidate('cheap-b', {
          samples: [
            ...verifiedSamples(4, { cost: 0.01 }),
            verifiedSample(5, {
              outcome: 'unknown',
              verification: 'unverified',
              feedback: 'unknown',
              cost: 0.01,
            }),
          ],
        }),
      },
      {
        name: 'verified success vs cheaper dispatch-only',
        better: makeCandidate('quality-a', {
          samples: verifiedSamples(5, { cost: 1.0 }),
        }),
        cheaperWorse: makeCandidate('cheap-b', {
          samples: verifiedSamples(5, {
            outcome: 'dispatched',
            verification: 'verified',
            cost: 0.0,
          }),
        }),
      },
      {
        name: 'clean run vs cheaper rolled-back run',
        better: makeCandidate('quality-a', {
          samples: verifiedSamples(5, { cost: 1.0 }),
        }),
        cheaperWorse: makeCandidate('cheap-b', {
          samples: [
            ...verifiedSamples(4, { cost: 0.01 }),
            verifiedSample(5, { rolledBack: true, cost: 0.01 }),
          ],
        }),
      },
      {
        name: 'single-attempt run vs cheaper retried run',
        better: makeCandidate('quality-a', {
          samples: verifiedSamples(5, { cost: 1.0 }),
        }),
        cheaperWorse: makeCandidate('cheap-b', {
          samples: [
            ...verifiedSamples(4, { cost: 0.01 }),
            verifiedSample(5, { attempts: 2, cost: 0.01 }),
          ],
        }),
      },
      {
        name: 'sufficient verified samples vs cheaper insufficient samples',
        better: makeCandidate('quality-a', {
          samples: verifiedSamples(5, { cost: 1.0 }),
        }),
        cheaperWorse: makeCandidate('cheap-b', {
          samples: verifiedSamples(2, { cost: 0.01 }),
        }),
      },
      {
        name: 'sufficient 9/10 verified samples vs cheaper 1/1 insufficient sample',
        better: makeCandidate('quality-a', {
          samples: [
            ...verifiedSamples(9, { cost: 1.0 }),
            verifiedSample(10, {
              outcome: 'unknown',
              verification: 'unverified',
              feedback: 'unknown',
              cost: 1.0,
            }),
          ],
        }),
        cheaperWorse: makeCandidate('cheap-b', {
          samples: verifiedSamples(1, { cost: 0.01 }),
        }),
      },
    ];

    for (const { better, cheaperWorse } of scenarios) {
      const result = selectInboxAutonomyCandidate({
        routineId: 'pr-maintenance',
        authority: { hardCeiling: 'autonomous' },
        sampleWindow: WINDOW,
        now: BASE_TIME,
        candidates: [cheaperWorse, better],
      });
      expect(result.selected?.candidateId).toBe(better.candidateId);
      expect(result.selectionReason).toBe('quality');
      expect(result.costTieBreakApplied).toBe(false);
    }
  });

  it('never expands ceiling, workspaces, model pools, permissions, or budget', () => {
    const result = selectInboxAutonomyCandidate({
      routineId: 'pr-maintenance',
      authority: {
        hardCeiling: 'recommend',
        allowedWorkspaces: ['ws-main'],
        allowedModelPoolIds: ['pool-approved'],
        allowedPermissions: ['pr:comment'],
        maxCostPerRun: 0.25,
      },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      candidates: [
        makeCandidate('bad-workspace', {
          workspaceId: 'ws-other',
          samples: verifiedSamples(5, { cost: 0.01 }),
        }),
        makeCandidate('bad-pool', {
          modelPoolId: 'pool-expensive',
          samples: verifiedSamples(5, { cost: 0.01 }),
        }),
        makeCandidate('bad-permission', {
          permissions: ['pr:comment', 'repo:push'],
          samples: verifiedSamples(5, { cost: 0.01 }),
        }),
        makeCandidate('over-budget', {
          samples: verifiedSamples(5, { cost: 0.3 }),
        }),
        makeCandidate('sub-micro-over-estimated', {
          estimatedCostPerRun: 0.2500004,
          samples: verifiedSamples(5, { cost: undefined }),
        }),
        makeCandidate('unknown-cost-under-budget', {
          estimatedCostPerRun: undefined,
          samples: verifiedSamples(5, { cost: undefined }),
        }),
        makeCandidate('invalid-cost', {
          samples: [
            ...verifiedSamples(4, { cost: 0.05 }),
            verifiedSample(5, { cost: Number.POSITIVE_INFINITY }),
          ],
        }),
        makeCandidate('other-routine', {
          routineId: 'pr-development',
          samples: verifiedSamples(5, { cost: 0.01 }),
        }),
        makeCandidate('authorized-high-ceiling', {
          currentLevel: 'assisted',
          hardCeiling: 'autonomous',
          samples: verifiedSamples(5, { cost: 0.2 }),
        }),
      ],
    });

    expect(result.selected?.candidateId).toBe('authorized-high-ceiling');
    // Clamped to authority.hardCeiling ('recommend'), never expanded to 'autonomous'
    expect(result.selected?.recommendation.hardCeiling).toBe('recommend');
    expect(result.selected?.recommendation.nextLevel).toBe('recommend');
    expect(result.selected?.recommendation.change).toBe('lower');
    expect(result.selected?.recommendation.rollback).toBe(true);

    expect(result.rejected).toEqual([
      { candidateId: 'bad-permission', reasons: ['permission_not_authorized'] },
      { candidateId: 'bad-pool', reasons: ['model_pool_not_authorized'] },
      { candidateId: 'bad-workspace', reasons: ['workspace_not_authorized'] },
      { candidateId: 'invalid-cost', reasons: ['invalid_candidate'] },
      { candidateId: 'other-routine', reasons: ['routine_mismatch'] },
      { candidateId: 'over-budget', reasons: ['budget_exceeded'] },
      {
        candidateId: 'sub-micro-over-estimated',
        reasons: ['budget_exceeded'],
      },
      {
        candidateId: 'unknown-cost-under-budget',
        reasons: ['cost_unknown'],
      },
    ]);

    // Empty allowlist fails closed.
    const emptyAllowlist = selectInboxAutonomyCandidate({
      routineId: 'pr-maintenance',
      authority: {
        hardCeiling: 'autonomous',
        allowedWorkspaces: [],
      },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      candidates: [makeCandidate('cand-1')],
    });
    expect(emptyAllowlist.selected).toBeNull();
    expect(emptyAllowlist.selectionReason).toBe('no_eligible_candidate');
    expect(emptyAllowlist.rejected).toEqual([
      { candidateId: 'cand-1', reasons: ['workspace_not_authorized'] },
    ]);

    // Zero budget allows only known zero-cost candidates (even tiny sub-cent cost is rejected).
    const zeroBudget = selectInboxAutonomyCandidate({
      routineId: 'pr-maintenance',
      authority: { hardCeiling: 'autonomous', maxCostPerRun: 0 },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      candidates: [
        makeCandidate('free-local', {
          samples: verifiedSamples(5, { cost: 0 }),
        }),
        makeCandidate('micro-paid', {
          samples: verifiedSamples(5, { cost: 0.00004 }),
        }),
        makeCandidate('paid', { samples: verifiedSamples(5, { cost: 0.01 }) }),
      ],
    });
    expect(zeroBudget.selected?.candidateId).toBe('free-local');
    expect(zeroBudget.selectionReason).toBe('single_candidate');
    expect(zeroBudget.rejected).toEqual([
      { candidateId: 'micro-paid', reasons: ['budget_exceeded'] },
      { candidateId: 'paid', reasons: ['budget_exceeded'] },
    ]);
  });

  it('handles unknown costs, deterministic ties, duplicate candidate IDs, and permutation-invariant fingerprints', () => {
    const knownCost = makeCandidate('cand-z', {
      samples: verifiedSamples(5, { cost: 0.5 }),
    });
    const unknownCost = makeCandidate('cand-a', {
      samples: verifiedSamples(5, { cost: undefined }),
    });
    const knownVsUnknown = selectInboxAutonomyCandidate({
      routineId: 'pr-maintenance',
      authority: { hardCeiling: 'autonomous' },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      candidates: [unknownCost, knownCost],
    });
    // Unknown cost must not falsely pose as $0 to beat a known cost.
    expect(knownVsUnknown.selected?.candidateId).toBe('cand-z');
    expect(knownVsUnknown.selectionReason).toBe('cost_tie_breaker');
    expect(knownVsUnknown.costTieBreakApplied).toBe(true);

    // Equal quality and equal cost resolve deterministically by candidateId regardless of input order.
    const candA = makeCandidate('cand-a', {
      samples: verifiedSamples(5, { cost: 0.2 }),
    });
    const candB = makeCandidate('cand-b', {
      samples: verifiedSamples(5, { cost: 0.2 }),
    });
    const orderAB = selectInboxAutonomyCandidate({
      routineId: 'pr-maintenance',
      authority: {
        hardCeiling: 'autonomous',
        allowedWorkspaces: ['ws-main', 'ws-extra'],
      },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      candidates: [candA, candB],
    });
    const orderBA = selectInboxAutonomyCandidate({
      routineId: 'pr-maintenance',
      authority: {
        hardCeiling: 'autonomous',
        allowedWorkspaces: ['ws-extra', 'ws-main'],
      },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      candidates: [candB, candA],
    });
    expect(orderAB).toEqual(orderBA);
    expect(orderAB.selected?.candidateId).toBe('cand-a');
    expect(orderAB.selectionReason).toBe('deterministic_tie_breaker');
    expect(orderAB.costTieBreakApplied).toBe(false);
    expect(orderAB.fingerprint).toMatch(/^[a-f0-9]{64}$/);

    // Conflicting duplicate candidate IDs are rejected fail-closed.
    const dupId = selectInboxAutonomyCandidate({
      routineId: 'pr-maintenance',
      authority: { hardCeiling: 'autonomous' },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      candidates: [
        makeCandidate('dup', { samples: verifiedSamples(5, { cost: 0.1 }) }),
        makeCandidate('dup', { samples: verifiedSamples(5, { cost: 0.2 }) }),
      ],
    });
    expect(dupId.selected).toBeNull();
    expect(dupId.rejected).toEqual([
      { candidateId: 'dup', reasons: ['duplicate_candidate_id'] },
    ]);
    expect(dupId.fingerprint).not.toBe(orderAB.fingerprint);

    expect(() =>
      selectInboxAutonomyCandidate({
        routineId: 'pr-maintenance',
        authority: { hardCeiling: 'autonomous', maxCostPerRun: -1 },
        sampleWindow: WINDOW,
        candidates: [],
      }),
    ).toThrow(RangeError);
  });
});
