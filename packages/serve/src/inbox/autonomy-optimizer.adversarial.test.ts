/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  optimizeInboxAutonomy,
  selectInboxAutonomyCandidate,
  type InboxAutonomyCandidate,
  type InboxAutonomyFeedback,
  type InboxAutonomyLevel,
  type InboxAutonomyOptimizerInput,
  type InboxAutonomyOutcome,
  type InboxAutonomySample,
} from './autonomy-optimizer.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const BASE_TIME = 1_760_000_000_000;
const WINDOW = {
  startAt: BASE_TIME - 30 * DAY_MS,
  endAt: BASE_TIME,
} as const;

function verifiedSample(
  index: number,
  overrides: Partial<InboxAutonomySample> = {},
): InboxAutonomySample {
  return {
    id: `sample-${index}`,
    routineId: 'pr-maintenance',
    recordedAt: BASE_TIME - index * HOUR_MS,
    outcome: 'success',
    verification: 'verified',
    verifiedHead: 'sha-current',
    currentHead: 'sha-current',
    feedback: 'agree',
    attempts: 1,
    duplicateDispatches: 0,
    cost: 0.1,
    rolledBack: false,
    ...overrides,
  };
}

function verifiedSamples(
  count: number,
  overrides: Partial<InboxAutonomySample> = {},
): InboxAutonomySample[] {
  return Array.from({ length: count }, (_, index) =>
    verifiedSample(index + 1, overrides),
  );
}

function baseInput(
  overrides: Partial<InboxAutonomyOptimizerInput> = {},
): InboxAutonomyOptimizerInput {
  return {
    routineId: 'pr-maintenance',
    currentLevel: 'recommend',
    hardCeiling: 'autonomous',
    sampleWindow: WINDOW,
    samples: verifiedSamples(5),
    now: BASE_TIME,
    ...overrides,
  };
}

function makeCandidate(
  candidateId: string,
  overrides: Partial<InboxAutonomyCandidate> = {},
): InboxAutonomyCandidate {
  return {
    candidateId,
    routineId: 'pr-maintenance',
    currentLevel: 'recommend',
    hardCeiling: 'autonomous',
    workspaceId: 'ws-main',
    modelPoolId: 'pool-approved',
    permissions: ['pr:comment'],
    samples: verifiedSamples(5, { cost: 0.2 }),
    ...overrides,
  };
}

const neutralNonSuccess = {
  outcome: 'unknown' as const,
  verification: 'verified' as const,
  feedback: 'unknown' as const,
};

describe('autonomy-optimizer adversarial & edge contracts', () => {
  it('fails closed on invalid runtime enum values and blank explicit heads', () => {
    const bogusVerification = optimizeInboxAutonomy(
      baseInput({
        samples: [
          ...verifiedSamples(4),
          verifiedSample(5, {
            verification: 'pending' as InboxAutonomySample['verification'],
          }),
        ],
      }),
    );
    expect(bogusVerification).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      rollback: false,
      reason: 'unverified_success',
    });
    expect(bogusVerification.metrics.unverifiedSuccessCount).toBe(1);
    expect(bogusVerification.metrics.verifiedSuccessCount).toBe(4);

    const bogusIntervention = optimizeInboxAutonomy(
      baseInput({
        samples: [
          ...verifiedSamples(4),
          verifiedSample(5, {
            humanIntervention:
              'manual_edit' as InboxAutonomySample['humanIntervention'],
          }),
        ],
      }),
    );
    expect(bogusIntervention).toMatchObject({
      nextLevel: 'observe',
      change: 'lower',
      rollback: true,
      reason: 'human_intervention',
    });

    const blankVerifiedHeadOnly = optimizeInboxAutonomy(
      baseInput({
        samples: [
          ...verifiedSamples(4),
          verifiedSample(5, { verifiedHead: '   ', currentHead: undefined }),
        ],
      }),
    );
    expect(blankVerifiedHeadOnly).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      reason: 'stale_verification',
    });
    expect(blankVerifiedHeadOnly.metrics.staleVerificationCount).toBe(1);

    const blankCurrentHead = optimizeInboxAutonomy(
      baseInput({
        samples: [
          ...verifiedSamples(4),
          verifiedSample(5, { verifiedHead: 'sha-1', currentHead: '   ' }),
        ],
      }),
    );
    expect(blankCurrentHead).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      reason: 'stale_verification',
    });
  });

  it('handles NaN, Infinity, negative numbers, saturation, and extreme timestamps safely', () => {
    for (const badDup of [Number.POSITIVE_INFINITY, Number.NaN]) {
      const result = optimizeInboxAutonomy(
        baseInput({
          samples: [
            ...verifiedSamples(4),
            verifiedSample(5, { duplicateDispatches: badDup }),
          ],
        }),
      );
      expect(result).toMatchObject({
        nextLevel: 'observe',
        change: 'lower',
        rollback: true,
        reason: 'duplicate_dispatch',
      });
      expect(Number.isFinite(result.metrics.duplicateDispatchCount)).toBe(true);
      expect(result.metrics.duplicateDispatchCount).toBeGreaterThan(0);
    }

    for (const badAttempts of [Number.POSITIVE_INFINITY, Number.NaN]) {
      const result = optimizeInboxAutonomy(
        baseInput({
          samples: [
            ...verifiedSamples(4),
            verifiedSample(5, { attempts: badAttempts }),
          ],
        }),
      );
      expect(result).toMatchObject({
        nextLevel: 'recommend',
        change: 'hold',
        rollback: false,
      });
      expect(result.reasonCodes).toContain('multiple_attempts');
      expect(Number.isFinite(result.metrics.retryCount)).toBe(true);
      expect(result.metrics.retryCount).toBeGreaterThan(0);
    }

    const negativeCounters = optimizeInboxAutonomy(
      baseInput({
        samples: verifiedSamples(5, {
          duplicateDispatches: -3,
          attempts: -2,
          cost: -5,
        }),
      }),
    );
    expect(negativeCounters.nextLevel).toBe('assisted');
    expect(negativeCounters.metrics).toMatchObject({
      duplicateDispatchCount: 0,
      retryCount: 0,
      totalAttempts: 5,
      totalCost: 0,
      averageCost: null,
    });

    const saturated = optimizeInboxAutonomy(
      baseInput({
        samples: verifiedSamples(5, {
          duplicateDispatches: Number.MAX_SAFE_INTEGER,
          attempts: Number.MAX_SAFE_INTEGER,
          cost: 1e308,
        }),
      }),
    );
    expect(saturated.rollback).toBe(true);
    expect(saturated.metrics.duplicateDispatchCount).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect(saturated.metrics.totalAttempts).toBe(Number.MAX_SAFE_INTEGER);
    expect(Number.isFinite(saturated.metrics.totalCost)).toBe(true);
    expect(Number.isFinite(saturated.metrics.averageCost ?? 0)).toBe(true);
    expect(saturated.metrics.averageCost).toBe(1e308);

    const extremeWindow = {
      startAt: -Number.MAX_SAFE_INTEGER,
      endAt: Number.MAX_SAFE_INTEGER,
    };
    const extremeTimes = optimizeInboxAutonomy({
      routineId: 'pr-maintenance',
      currentLevel: 'recommend',
      hardCeiling: 'autonomous',
      sampleWindow: extremeWindow,
      now: Number.MAX_SAFE_INTEGER,
      samples: [
        verifiedSample(1, { recordedAt: -Number.MAX_SAFE_INTEGER }),
        verifiedSample(2, { recordedAt: -0 }),
        verifiedSample(3, { recordedAt: 0 }),
        verifiedSample(4, { recordedAt: Number.MAX_SAFE_INTEGER - 1 }),
        verifiedSample(5, { recordedAt: Number.MAX_SAFE_INTEGER }),
        verifiedSample(6, { recordedAt: Number.NaN, outcome: 'failure' }),
        verifiedSample(7, {
          recordedAt: Number.POSITIVE_INFINITY,
          outcome: 'failure',
        }),
      ],
    });
    expect(extremeTimes.metrics.sampleCount).toBe(5);
    expect(extremeTimes.nextLevel).toBe('assisted');
  });

  it('preserves full negative signal set on contradictory sample.id conflicts', () => {
    const result = optimizeInboxAutonomy(
      baseInput({
        currentLevel: 'assisted',
        samples: [
          ...verifiedSamples(4, { cost: 0.1 }),
          verifiedSample(5, {
            outcome: 'success',
            verification: 'verified',
            feedback: 'agree',
            cost: 0.1,
          }),
          verifiedSample(5, {
            outcome: 'failure',
            verification: 'verified',
            rolledBack: true,
            humanIntervention: 'takeover',
            duplicateDispatches: 2,
            attempts: 3,
            feedback: 'disagree',
            cost: 0.9,
          }),
        ],
      }),
    );
    expect(result).toMatchObject({
      nextLevel: 'recommend',
      change: 'lower',
      rollback: true,
    });
    expect(result.metrics).toMatchObject({
      sampleCount: 5,
      verifiedSuccessCount: 4,
      failureCount: 1,
      rollbackCount: 1,
      humanInterventionCount: 1,
      humanTakeoverCount: 1,
      duplicateDispatchCount: 2,
      retryCount: 2,
      totalAttempts: 7,
      disagreementCount: 1,
    });
    expect(result.metrics.conflictCount).toBeGreaterThanOrEqual(2);
    expect(result.metrics.averageCost).toBe(0.26);
    expect(result.reasonCodes).toEqual(
      expect.arrayContaining([
        'rollback',
        'failure',
        'human_intervention',
        'duplicate_dispatch',
        'recent_degradation',
        'multiple_attempts',
        'conflicting_feedback',
        'negative_feedback',
      ]),
    );
  });

  it('enforces exact rate precision for minSuccessRate, recent_degradation, and thresholds', () => {
    // 4/5 = 0.8 < 0.80004 must not slip past 4-digit rounding.
    const subBasisPointShortfall = optimizeInboxAutonomy(
      baseInput({
        thresholds: { minSuccessRate: 0.80004 },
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
    expect(subBasisPointShortfall).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      reason: 'low_success_rate',
    });

    // Non-positive minSamples/minVerifiedSuccesses fall back to defaults instead of dropping to 1.
    const negativeThresholds = optimizeInboxAutonomy(
      baseInput({
        samples: verifiedSamples(3),
        thresholds: { minSamples: -5, minVerifiedSuccesses: 0 },
      }),
    );
    expect(negativeThresholds).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      reason: 'insufficient_samples',
    });

    // Tiny positive minSuccessRate (0.00001) is preserved rather than rounded down to 0.
    const tinyThreshold = optimizeInboxAutonomy(
      baseInput({
        thresholds: {
          minSamples: 5,
          minVerifiedSuccesses: 1,
          minSuccessRate: 0.00001,
        },
        samples: [
          verifiedSample(1),
          ...Array.from({ length: 4 }, (_, i) =>
            verifiedSample(i + 2, {
              outcome: 'unknown',
              verification: 'unverified',
              feedback: 'unknown',
            }),
          ),
        ],
      }),
    );
    expect(tinyThreshold.nextLevel).toBe('assisted');

    // Earlier 5/5 (100%) -> recent 4/5 (80%) stays healthy at minSuccessRate 0.8,
    // but degrades when minSuccessRate is 0.80004.
    const boundarySamples = [
      ...Array.from({ length: 5 }, (_, i) =>
        verifiedSample(i + 1, { recordedAt: BASE_TIME - (20 - i) * DAY_MS }),
      ),
      ...Array.from({ length: 4 }, (_, i) =>
        verifiedSample(i + 6, { recordedAt: BASE_TIME - (4 - i) * DAY_MS }),
      ),
      verifiedSample(10, {
        recordedAt: BASE_TIME - HOUR_MS,
        outcome: 'unknown',
        verification: 'unverified',
        feedback: 'unknown',
      }),
    ];
    const atMinRate = optimizeInboxAutonomy(
      baseInput({
        samples: boundarySamples,
        thresholds: { minSuccessRate: 0.8 },
      }),
    );
    expect(atMinRate.reasonCodes).not.toContain('recent_degradation');
    expect(atMinRate.nextLevel).toBe('assisted');

    const belowExactMinRate = optimizeInboxAutonomy(
      baseInput({
        samples: boundarySamples,
        thresholds: { minSuccessRate: 0.80004 },
      }),
    );
    expect(belowExactMinRate.reasonCodes).toContain('recent_degradation');
    expect(belowExactMinRate.nextLevel).toBe('recommend');

    // Exact cross-multiplication: earlier 1/3 vs recent 2/6 are mathematically equal -> no degradation.
    const equalFractions = optimizeInboxAutonomy(
      baseInput({
        thresholds: {
          minSamples: 9,
          minVerifiedSuccesses: 1,
          minSuccessRate: 0.8,
        },
        samples: [
          verifiedSample(1, { recordedAt: BASE_TIME - 20 * DAY_MS }),
          verifiedSample(2, {
            recordedAt: BASE_TIME - 19 * DAY_MS,
            outcome: 'unknown',
            verification: 'unverified',
            feedback: 'unknown',
          }),
          verifiedSample(3, {
            recordedAt: BASE_TIME - 18 * DAY_MS,
            outcome: 'unknown',
            verification: 'unverified',
            feedback: 'unknown',
          }),
          verifiedSample(4, { recordedAt: BASE_TIME - 3 * DAY_MS }),
          verifiedSample(5, { recordedAt: BASE_TIME - 2 * DAY_MS }),
          ...Array.from({ length: 4 }, (_, i) =>
            verifiedSample(i + 6, {
              recordedAt: BASE_TIME - (i + 1) * HOUR_MS,
              outcome: 'unknown',
              verification: 'unverified',
              feedback: 'unknown',
            }),
          ),
        ],
      }),
    );
    expect(equalFractions.reasonCodes).not.toContain('recent_degradation');
    expect(equalFractions.reason).toBe('low_success_rate');

    // recentWindowMs === 0 includes only samples with recordedAt >= now.
    const zeroRecentWindow = optimizeInboxAutonomy(
      baseInput({
        thresholds: { recentWindowMs: 0 },
        samples: [
          ...Array.from({ length: 4 }, (_, i) =>
            verifiedSample(i + 1, { recordedAt: BASE_TIME - (i + 1) * 1000 }),
          ),
          verifiedSample(5, {
            recordedAt: BASE_TIME,
            outcome: 'unknown',
            verification: 'unverified',
            feedback: 'unknown',
          }),
        ],
      }),
    );
    expect(zeroRecentWindow.metrics.recentSampleCount).toBe(1);
    expect(zeroRecentWindow.reasonCodes).toContain('recent_degradation');
  });

  it('enforces exact decimal per-run budget without 6-digit rounding bypass or binary float false rejections', () => {
    const selection = selectInboxAutonomyCandidate({
      routineId: 'pr-maintenance',
      authority: { hardCeiling: 'autonomous', maxCostPerRun: 0.25 },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      candidates: [
        makeCandidate('sub-micro-over-observed', {
          samples: verifiedSamples(5, { cost: 0.2500004 }),
        }),
        makeCandidate('exact-on-budget', {
          samples: verifiedSamples(5, { cost: 0.25 }),
        }),
      ],
    });
    expect(selection.selected?.candidateId).toBe('exact-on-budget');
    expect(selection.rejected).toEqual([
      { candidateId: 'sub-micro-over-observed', reasons: ['budget_exceeded'] },
    ]);

    // 0.1 + 0.2 = 0.30000000000000004 in binary float, but exact decimal mean is 0.15 <= 0.15.
    const decimalExact = selectInboxAutonomyCandidate({
      routineId: 'pr-maintenance',
      authority: { hardCeiling: 'autonomous', maxCostPerRun: 0.15 },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      candidates: [
        makeCandidate('exact-mean-015', {
          samples: [
            verifiedSample(1, { cost: 0.1 }),
            verifiedSample(2, { cost: 0.2 }),
            verifiedSample(3, { cost: 0.15 }),
            verifiedSample(4, { cost: 0.1 }),
            verifiedSample(5, { cost: 0.2 }),
          ],
        }),
        makeCandidate('micro-over-mixed', {
          samples: [
            verifiedSample(1, { cost: 0.1 }),
            verifiedSample(2, { cost: 0.2 }),
            verifiedSample(3, { cost: 0.1500003 }),
            verifiedSample(4, { cost: 0.1 }),
            verifiedSample(5, { cost: 0.2 }),
          ],
        }),
      ],
    });
    expect(decimalExact.selected?.candidateId).toBe('exact-mean-015');
    expect(decimalExact.rejected).toEqual([
      { candidateId: 'micro-over-mixed', reasons: ['budget_exceeded'] },
    ]);

    // Tiny non-zero budget: 0.0000004 must still be rejected against 0.0000001.
    const tinyBudget = selectInboxAutonomyCandidate({
      routineId: 'pr-maintenance',
      authority: { hardCeiling: 'autonomous', maxCostPerRun: 0.0000001 },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      candidates: [
        makeCandidate('too-expensive-nano', {
          samples: verifiedSamples(5, { cost: 0.0000004 }),
        }),
      ],
    });
    expect(tinyBudget.selected).toBeNull();
    expect(tinyBudget.rejected).toEqual([
      { candidateId: 'too-expensive-nano', reasons: ['budget_exceeded'] },
    ]);
  });

  it('never lets rounding flatten quality differences into a cost tie-breaker', () => {
    // At hardCeiling, both hold at 'recommend', but passing candidate beats low_success_rate cheaper candidate.
    const ceilingResult = selectInboxAutonomyCandidate({
      routineId: 'pr-maintenance',
      authority: { hardCeiling: 'recommend' },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      thresholds: { minSuccessRate: 0.80004 },
      candidates: [
        makeCandidate('cheap-below-threshold', {
          currentLevel: 'recommend',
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
        makeCandidate('expensive-above-threshold', {
          currentLevel: 'recommend',
          samples: verifiedSamples(5, { cost: 1.0 }),
        }),
      ],
    });
    expect(ceilingResult.selected?.candidateId).toBe(
      'expensive-above-threshold',
    );
    expect(ceilingResult.selectionReason).toBe('quality');
    expect(ceilingResult.costTieBreakApplied).toBe(false);

    // Low confidence below 4-digit precision still favors more verified evidence over lower cost.
    const lowConfidence = selectInboxAutonomyCandidate({
      routineId: 'pr-maintenance',
      authority: { hardCeiling: 'autonomous' },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      thresholds: { minSamples: 100_000, minVerifiedSuccesses: 100_000 },
      candidates: [
        makeCandidate('cheap-one', {
          samples: verifiedSamples(1, { cost: 0.01 }),
        }),
        makeCandidate('expensive-two', {
          samples: verifiedSamples(2, { cost: 1.0 }),
        }),
      ],
    });
    expect(lowConfidence.selected?.candidateId).toBe('expensive-two');
    expect(lowConfidence.selectionReason).toBe('quality');
    expect(lowConfidence.costTieBreakApplied).toBe(false);
  });

  it('resists prototype pollution, special keys, malformed inputs, and preserves canonical fingerprints', () => {
    const cleanSampleJson = JSON.stringify(verifiedSample(1));
    const pollutedSample = JSON.parse(
      `${cleanSampleJson.slice(0, -1)},"__proto__":{"polluted":true},"extraIgnored":"noise"}`,
    ) as InboxAutonomySample;
    const pollutedWindow = JSON.parse(
      `{"startAt":${WINDOW.startAt},"endAt":${WINDOW.endAt},"__proto__":{"polluted":true},"label":"extra"}`,
    ) as InboxAutonomyOptimizerInput['sampleWindow'];
    expect(Object.hasOwn(pollutedSample, '__proto__')).toBe(true);
    expect(Object.hasOwn(pollutedWindow, '__proto__')).toBe(true);
    const baseline = optimizeInboxAutonomy(
      baseInput({ samples: verifiedSamples(5) }),
    );
    const withPollution = optimizeInboxAutonomy(
      baseInput({
        sampleWindow: pollutedWindow,
        samples: [pollutedSample, ...verifiedSamples(5).slice(1)],
      }),
    );
    expect(withPollution).toEqual(baseline);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();

    const cleanCandidateJson = JSON.stringify(makeCandidate('cand-clean'));
    const pollutedCandidate = JSON.parse(
      `${cleanCandidateJson.slice(0, -1)},"__proto__":{"polluted":true,"hardCeiling":"autonomous"},"extra":"ignored"}`,
    ) as InboxAutonomyCandidate;
    expect(Object.hasOwn(pollutedCandidate, '__proto__')).toBe(true);
    const cleanSelection = selectInboxAutonomyCandidate({
      routineId: 'pr-maintenance',
      authority: { hardCeiling: 'recommend' },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      candidates: [makeCandidate('cand-clean')],
    });
    const pollutedSelection = selectInboxAutonomyCandidate({
      routineId: 'pr-maintenance',
      authority: { hardCeiling: 'recommend' },
      sampleWindow: pollutedWindow,
      now: BASE_TIME,
      candidates: [pollutedCandidate],
    });
    expect(pollutedSelection).toEqual(cleanSelection);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();

    // Object.prototype key names as IDs work safely without collision.
    const protoIds = selectInboxAutonomyCandidate({
      routineId: '__proto__',
      authority: {
        hardCeiling: 'autonomous',
        allowedWorkspaces: ['toString'],
        allowedModelPoolIds: ['constructor'],
        allowedPermissions: ['valueOf'],
      },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      candidates: [
        {
          candidateId: '__proto__',
          routineId: '__proto__',
          currentLevel: 'recommend',
          workspaceId: 'toString',
          modelPoolId: 'constructor',
          permissions: ['valueOf'],
          samples: verifiedSamples(5, {
            routineId: '__proto__',
            id: 'constructor',
          }).map((s, idx) => ({
            ...s,
            id: idx === 0 ? '__proto__' : `constructor-${idx}`,
          })),
        },
      ],
    });
    expect(protoIds.selected?.candidateId).toBe('__proto__');
    expect(protoIds.selected?.recommendation.nextLevel).toBe('assisted');

    expect(() =>
      optimizeInboxAutonomy(
        baseInput({ currentLevel: '__proto__' as InboxAutonomyLevel }),
      ),
    ).toThrow(RangeError);
    expect(() =>
      optimizeInboxAutonomy(
        baseInput({ hardCeiling: 'constructor' as InboxAutonomyLevel }),
      ),
    ).toThrow(RangeError);
    expect(() =>
      optimizeInboxAutonomy(
        baseInput({
          currentLevel: Object.create(null) as unknown as InboxAutonomyLevel,
        }),
      ),
    ).toThrow(RangeError);
    expect(() =>
      optimizeInboxAutonomy(null as unknown as InboxAutonomyOptimizerInput),
    ).toThrow(RangeError);
    expect(() =>
      selectInboxAutonomyCandidate({
        routineId: 'pr-maintenance',
        authority: {
          hardCeiling: 'autonomous',
          allowedWorkspaces: 'ws-main' as unknown as readonly string[],
        },
        sampleWindow: WINDOW,
        candidates: [],
      }),
    ).toThrow(RangeError);

    // Reordered candidate replay with extra fields / circular ref folds cleanly;
    // malformed candidates and NaN vs undefined conflicts fail closed without throwing.
    const cyclicCandidate = makeCandidate('clean-cand', {
      permissions: ['pr:comment', 'pr:label'],
      samples: verifiedSamples(5, { cost: 0.2 }),
    }) as InboxAutonomyCandidate & { self?: unknown };
    cyclicCandidate.self = cyclicCandidate;
    const reorderedReplay = makeCandidate('clean-cand', {
      permissions: ['pr:label', 'pr:comment', 'pr:label'],
      samples: [
        ...verifiedSamples(5, { cost: 0.2 }).reverse(),
        verifiedSample(1, { cost: 0.2 }),
      ],
    });
    const malformed = selectInboxAutonomyCandidate({
      routineId: 'pr-maintenance',
      authority: {
        hardCeiling: 'autonomous',
        allowedWorkspaces: ['ws-main'],
        allowedModelPoolIds: ['pool-approved'],
        allowedPermissions: ['pr:comment', 'pr:label'],
      },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      candidates: [
        cyclicCandidate,
        reorderedReplay,
        null as unknown as InboxAutonomyCandidate,
        makeCandidate('bad-samples', {
          samples: 'not-an-array' as unknown as readonly InboxAutonomySample[],
        }),
        makeCandidate('bad-perms', {
          permissions: ['pr:comment', '   '],
        }),
        makeCandidate('nan-conflict', { estimatedCostPerRun: undefined }),
        makeCandidate('nan-conflict', { estimatedCostPerRun: Number.NaN }),
        makeCandidate('null-proto-cost', {
          estimatedCostPerRun: Object.create(null) as unknown as number,
          samples: verifiedSamples(5, {
            cost: Object.create(null) as unknown as number,
          }),
        }),
      ],
    });
    expect(malformed.selected?.candidateId).toBe('clean-cand');
    expect(malformed.rejected).toEqual([
      { candidateId: '', reasons: ['invalid_candidate'] },
      {
        candidateId: 'bad-perms',
        reasons: ['invalid_candidate', 'permission_not_authorized'],
      },
      { candidateId: 'bad-samples', reasons: ['invalid_candidate'] },
      {
        candidateId: 'nan-conflict',
        reasons: ['duplicate_candidate_id', 'invalid_candidate'],
      },
      { candidateId: 'null-proto-cost', reasons: ['invalid_candidate'] },
    ]);

    // Canonical fingerprint invariance: key order, -0 vs 0, optional defaults vs omitted.
    const compact = optimizeInboxAutonomy({
      routineId: 'pr-maintenance',
      currentLevel: 'recommend',
      hardCeiling: 'autonomous',
      sampleWindow: { startAt: -0, endAt: 1000 },
      now: -0,
      samples: [
        {
          id: 's1',
          routineId: 'pr-maintenance',
          recordedAt: -0,
          outcome: 'success',
          verification: 'verified',
          cost: -0,
        },
      ],
    });
    const explicitDefaults = optimizeInboxAutonomy({
      now: 0,
      samples: [
        {
          cost: 0.0,
          rolledBack: false,
          attempts: 1,
          duplicateDispatches: 0,
          feedback: 'unknown',
          humanIntervention: 'none',
          currentHead: undefined,
          verifiedHead: undefined,
          verification: 'verified',
          outcome: 'success',
          recordedAt: 0,
          routineId: 'pr-maintenance',
          id: 's1',
        },
      ],
      sampleWindow: { endAt: 1000, startAt: 0 },
      hardCeiling: 'autonomous',
      currentLevel: 'recommend',
      routineId: 'pr-maintenance',
    });
    expect(explicitDefaults).toEqual(compact);
  });

  it('fails closed on malformed runtime outcome, feedback, and rolledBack values', () => {
    const run = (extra: Partial<InboxAutonomySample>) =>
      optimizeInboxAutonomy(
        baseInput({
          currentLevel: 'assisted',
          samples: [...verifiedSamples(5), verifiedSample(6, extra)],
        }),
      );

    for (const bad of [
      'FAILURE',
      'Failure',
      ' failure ',
      'FAILED',
      undefined,
    ]) {
      expect(
        run({ outcome: bad as unknown as InboxAutonomyOutcome }),
      ).toMatchObject({
        nextLevel: 'recommend',
        change: 'lower',
        rollback: true,
        reason: 'failure',
        metrics: { failureCount: 1, verifiedSuccessCount: 5 },
      });
    }

    for (const bad of ['Disagree', 'DISAGREE', ' disagree ', 'Conflict']) {
      const result = run({
        feedback: bad as unknown as InboxAutonomyFeedback,
      });
      expect(result).toMatchObject({
        nextLevel: 'assisted',
        change: 'hold',
        rollback: false,
        metrics: { verifiedSuccessCount: 5 },
      });
      expect(result.metrics.conflictCount).toBeGreaterThanOrEqual(1);
      expect(result.reasonCodes).toContain('conflicting_feedback');
    }

    for (const bad of ['true', 'false', 1, 0, 'yes', {}]) {
      expect(run({ rolledBack: bad as unknown as boolean })).toMatchObject({
        nextLevel: 'recommend',
        change: 'lower',
        rollback: true,
        reason: 'rollback',
        metrics: { rollbackCount: 1, verifiedSuccessCount: 5 },
      });
    }

    const omitted = optimizeInboxAutonomy(
      baseInput({
        currentLevel: 'recommend',
        samples: verifiedSamples(5, {
          feedback: undefined,
          rolledBack: undefined,
        }),
      }),
    );
    expect(omitted).toMatchObject({
      nextLevel: 'assisted',
      change: 'raise',
      rollback: false,
    });
    expect(omitted.metrics.verifiedSuccessCount).toBe(5);
  });

  it('breaks equal-quality cost ties on exact unrounded averages and estimates', () => {
    const run = (candidates: InboxAutonomyCandidate[]) =>
      selectInboxAutonomyCandidate({
        routineId: 'pr-maintenance',
        authority: { hardCeiling: 'autonomous' },
        sampleWindow: WINDOW,
        now: BASE_TIME,
        candidates,
      });

    const observed = run([
      makeCandidate('a-expensive', {
        samples: verifiedSamples(5, { cost: 0.1000002 }),
      }),
      makeCandidate('b-cheaper', {
        samples: verifiedSamples(5, { cost: 0.1000001 }),
      }),
    ]);
    expect(observed).toMatchObject({
      selectionReason: 'cost_tie_breaker',
      costTieBreakApplied: true,
      selected: { candidateId: 'b-cheaper', effectiveCost: 0.1000001 },
    });
    expect(observed.candidates[1]?.effectiveCost).toBe(0.1000002);

    const estimated = run([
      makeCandidate('a-estimated', {
        estimatedCostPerRun: 0.1000002,
        samples: verifiedSamples(5, { cost: undefined }),
      }),
      makeCandidate('b-estimated', {
        estimatedCostPerRun: 0.1000001,
        samples: verifiedSamples(5, { cost: undefined }),
      }),
    ]);
    expect(estimated).toMatchObject({
      selectionReason: 'cost_tie_breaker',
      costTieBreakApplied: true,
      selected: { candidateId: 'b-estimated', effectiveCost: 0.1000001 },
    });

    const zeroEstimate = run([
      makeCandidate('zero', { estimatedCostPerRun: -0, samples: [] }),
    ]);
    expect(Object.is(zeroEstimate.selected?.effectiveCost, 0)).toBe(true);
  });

  it('pins exact minSuccessRate and recent-degradation ratios below 4-digit rounding', () => {
    const batch = (
      count: number,
      successes: number,
      prefix: string,
      startAt: number,
    ): InboxAutonomySample[] =>
      Array.from({ length: count }, (_, i) =>
        verifiedSample(0, {
          id: `${prefix}-${i}`,
          recordedAt: startAt - i,
          ...(i < successes ? {} : neutralNonSuccess),
        }),
      );

    expect(
      optimizeInboxAutonomy(
        baseInput({
          currentLevel: 'recommend',
          samples: batch(25000, 19999, 'short', BASE_TIME),
        }),
      ),
    ).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      reason: 'low_success_rate',
      metrics: { verifiedSuccessCount: 19999, verifiedSuccessRate: 0.8 },
    });

    expect(
      optimizeInboxAutonomy(
        baseInput({
          currentLevel: 'recommend',
          samples: [
            ...batch(5, 5, 'early', BASE_TIME - 10 * DAY_MS),
            ...batch(25000, 19999, 'recent', BASE_TIME),
          ],
        }),
      ),
    ).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      reason: 'recent_degradation',
      metrics: { recentSampleCount: 25000 },
    });
  });

  it('compares candidate success rates exactly instead of via 4-digit rounded values', () => {
    const candidate = (candidateId: string, total: number, verified: number) =>
      makeCandidate(candidateId, {
        samples: Array.from({ length: total }, (_, i) =>
          verifiedSample(0, {
            id: `${candidateId}-${i}`,
            recordedAt: BASE_TIME - i * 1000,
            ...(i < verified ? {} : neutralNonSuccess),
          }),
        ),
      });

    const selection = selectInboxAutonomyCandidate({
      routineId: 'pr-maintenance',
      authority: { hardCeiling: 'autonomous' },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      thresholds: { minSamples: 2000, minVerifiedSuccesses: 4 },
      candidates: [
        candidate('a-exact-rate', 201, 200),
        candidate('b-larger-confidence', 1000, 995),
      ],
    });
    expect(selection.selected?.candidateId).toBe('a-exact-rate');
    expect(selection.selectionReason).toBe('quality');
    expect(selection.costTieBreakApplied).toBe(false);
  });
});
