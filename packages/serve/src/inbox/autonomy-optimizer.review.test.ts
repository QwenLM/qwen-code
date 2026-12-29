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
  type InboxAutonomySample,
} from './autonomy-optimizer.js';
import {
  BASE_TIME,
  DAY_MS,
  HOUR_MS,
  WINDOW,
  baseInput,
  makeCandidate,
  verifiedSample,
  verifiedSamples,
} from './autonomy-optimizer.test-helper.js';

const selectionBase = (
  candidates: InboxAutonomyCandidate[],
  authority = { hardCeiling: 'autonomous' as const },
  routineId = 'pr-maintenance',
) =>
  selectInboxAutonomyCandidate({
    routineId,
    authority,
    sampleWindow: WINDOW,
    now: BASE_TIME,
    candidates,
  });

describe('autonomy-optimizer review regressions', () => {
  it('fails closed when unverified evidence has a head mismatch or missing verified head', () => {
    const headMismatch = optimizeInboxAutonomy(
      baseInput({
        currentLevel: 'assisted',
        samples: [
          ...verifiedSamples(4),
          verifiedSample(5, {
            outcome: 'unknown',
            verification: 'unverified',
            verifiedHead: 'sha-old',
            currentHead: 'sha-new',
            feedback: 'unknown',
          }),
        ],
      }),
    );
    expect(headMismatch).toMatchObject({
      nextLevel: 'assisted',
      change: 'hold',
      rollback: false,
      reason: 'stale_verification',
      metrics: { staleVerificationCount: 1, verifiedSuccessCount: 4 },
    });

    const missingVerifiedHead = optimizeInboxAutonomy(
      baseInput({
        currentLevel: 'assisted',
        samples: [
          ...verifiedSamples(4),
          verifiedSample(5, {
            outcome: 'unknown',
            verification: 'unverified',
            verifiedHead: undefined,
            currentHead: 'sha-new',
            feedback: 'unknown',
          }),
        ],
      }),
    );
    expect(missingVerifiedHead).toMatchObject({
      nextLevel: 'assisted',
      change: 'hold',
      reason: 'stale_verification',
      metrics: { staleVerificationCount: 1 },
    });

    const alignedHeads = optimizeInboxAutonomy(
      baseInput({
        currentLevel: 'assisted',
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
    expect(alignedHeads).toMatchObject({
      nextLevel: 'autonomous',
      change: 'raise',
      reason: 'promotion_ready',
      metrics: { staleVerificationCount: 0 },
    });
  });

  it('excludes blank-id samples from counts/rates and blocks promotion independently', () => {
    const blankFillsQuota = optimizeInboxAutonomy(
      baseInput({
        samples: [
          ...verifiedSamples(4),
          verifiedSample(5, {
            id: '   ',
            outcome: 'unknown',
            verification: 'unverified',
            feedback: 'unknown',
          }),
        ],
      }),
    );
    expect(blankFillsQuota).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      rollback: false,
      metrics: {
        sampleCount: 4,
        verifiedSuccessCount: 4,
        blankIdSampleCount: 1,
        verifiedSuccessRate: 1,
        recentSampleCount: 4,
        recentVerifiedSuccessRate: 1,
      },
    });
    expect(blankFillsQuota.reasonCodes).toEqual(
      expect.arrayContaining(['missing_sample_id', 'insufficient_samples']),
    );
    expect(blankFillsQuota.reasonCodes).not.toContain('promotion_ready');

    const blankBlocksEvenWithEnoughSamples = optimizeInboxAutonomy(
      baseInput({
        samples: [
          ...verifiedSamples(5),
          verifiedSample(6, {
            id: '   ',
            outcome: 'unknown',
            feedback: 'unknown',
          }),
        ],
      }),
    );
    expect(blankBlocksEvenWithEnoughSamples).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      rollback: false,
      metrics: { sampleCount: 5, blankIdSampleCount: 1 },
    });
    expect(blankBlocksEvenWithEnoughSamples.reasonCodes).toContain(
      'missing_sample_id',
    );

    const anonymousFailure = optimizeInboxAutonomy(
      baseInput({
        currentLevel: 'assisted',
        samples: [
          ...verifiedSamples(4),
          verifiedSample(5, { id: '   ', outcome: 'failure' }),
        ],
      }),
    );
    expect(anonymousFailure).toMatchObject({
      nextLevel: 'recommend',
      change: 'lower',
      rollback: true,
      reason: 'failure',
      metrics: { sampleCount: 4, failureCount: 1, blankIdSampleCount: 1 },
    });
  });

  it('keeps candidate rejection and fingerprint invariant to order with cross-routine samples', () => {
    const candidateWithInvalidSample = makeCandidate('same', {
      routineId: 'other',
      samples: [verifiedSample(1, { routineId: 'r', cost: -1 })],
    });
    const emptyCandidate = makeCandidate('same', {
      routineId: 'other',
      samples: [],
    });
    const forward = selectInboxAutonomyCandidate({
      routineId: 'r',
      authority: { hardCeiling: 'autonomous' },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      candidates: [emptyCandidate, candidateWithInvalidSample],
    });
    const reverse = selectInboxAutonomyCandidate({
      routineId: 'r',
      authority: { hardCeiling: 'autonomous' },
      sampleWindow: WINDOW,
      now: BASE_TIME,
      candidates: [candidateWithInvalidSample, emptyCandidate],
    });
    expect(reverse).toEqual(forward);
    expect(forward.selected).toBeNull();
    expect(forward.rejected).toEqual([
      {
        candidateId: 'same',
        reasons: [
          'duplicate_candidate_id',
          'invalid_candidate',
          'routine_mismatch',
        ],
      },
    ]);
  });

  it('normalizes whitespace-padded routineId on both control and record sides', () => {
    const baseline = optimizeInboxAutonomy(baseInput());
    expect(
      optimizeInboxAutonomy(baseInput({ routineId: ' pr-maintenance ' })),
    ).toEqual(baseline);
    expect(
      optimizeInboxAutonomy(
        baseInput({
          samples: verifiedSamples(5, { routineId: ' pr-maintenance ' }),
        }),
      ),
    ).toEqual(baseline);

    const selectedBase = selectionBase([makeCandidate('cand-a')]);
    expect(
      selectionBase([makeCandidate('cand-a')], undefined, ' pr-maintenance '),
    ).toEqual(selectedBase);
    expect(
      selectionBase([
        makeCandidate('cand-a', { routineId: ' pr-maintenance ' }),
      ]),
    ).toEqual(selectedBase);
  });

  it('dedupes representation-equivalent candidates and reports every non-record', () => {
    const workspaceVariant = selectionBase([
      makeCandidate('x', { workspaceId: undefined }),
      makeCandidate('x', { workspaceId: '   ' }),
    ]);
    expect(workspaceVariant.selected?.candidateId).toBe('x');
    expect(workspaceVariant.rejected).toEqual([]);

    const poolVariant = selectionBase([
      makeCandidate('x', { modelPoolId: undefined }),
      makeCandidate('x', { modelPoolId: '   ' }),
    ]);
    expect(poolVariant.selected?.candidateId).toBe('x');
    expect(poolVariant.rejected).toEqual([]);

    const permissionsVariant = selectionBase([
      makeCandidate('x', { permissions: undefined }),
      makeCandidate('x', { permissions: [] }),
    ]);
    expect(permissionsVariant.selected?.candidateId).toBe('x');
    expect(permissionsVariant.rejected).toEqual([]);

    const ceilingVariant = selectionBase([
      makeCandidate('x', { hardCeiling: undefined }),
      makeCandidate('x', { hardCeiling: 'autonomous' }),
    ]);
    expect(ceilingVariant.selected?.candidateId).toBe('x');
    expect(ceilingVariant.rejected).toEqual([]);

    const distinctCeilings = selectionBase([
      makeCandidate('x', { hardCeiling: 'recommend' }),
      makeCandidate('x', { hardCeiling: 'assisted' }),
    ]);
    expect(distinctCeilings.selected).toBeNull();
    expect(distinctCeilings.rejected).toEqual([
      { candidateId: 'x', reasons: ['duplicate_candidate_id'] },
    ]);

    const nonRecords = selectionBase([
      null as unknown as InboxAutonomyCandidate,
      [] as unknown as InboxAutonomyCandidate,
      makeCandidate('good'),
    ]);
    expect(nonRecords.selected?.candidateId).toBe('good');
    expect(nonRecords.rejected).toEqual([
      { candidateId: '', reasons: ['invalid_candidate'] },
      { candidateId: '', reasons: ['invalid_candidate'] },
    ]);

    const singleNull = selectionBase([
      null as unknown as InboxAutonomyCandidate,
    ]);
    expect(singleNull.selected).toBeNull();
    expect(singleNull.rejected).toEqual([
      { candidateId: '', reasons: ['invalid_candidate'] },
    ]);

    const estimateUndefinedVsNan = selectionBase(
      [
        makeCandidate('x', {
          estimatedCostPerRun: undefined,
          samples: verifiedSamples(5, { cost: undefined }),
        }),
        makeCandidate('x', {
          estimatedCostPerRun: Number.NaN,
          samples: verifiedSamples(5, { cost: undefined }),
        }),
      ],
      { hardCeiling: 'autonomous' },
    );
    expect(estimateUndefinedVsNan.selected).toBeNull();
    expect(estimateUndefinedVsNan.rejected).toEqual([
      {
        candidateId: 'x',
        reasons: ['duplicate_candidate_id', 'invalid_candidate'],
      },
    ]);
  });

  it('folds very large replay groups without aborting evaluation', () => {
    const samples: InboxAutonomySample[] = Array.from(
      { length: 150_000 },
      (_, index) =>
        verifiedSample(0, {
          id: 'hot-1',
          recordedAt: BASE_TIME - index,
        }),
    );
    const result = optimizeInboxAutonomy(baseInput({ samples }));
    expect(result).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      rollback: false,
      metrics: {
        sampleCount: 1,
        verifiedSuccessCount: 0,
        totalAttempts: 1,
      },
    });
    expect(result.metrics.conflictCount).toBeGreaterThanOrEqual(1);
    expect(result.reasonCodes).toContain('conflicting_feedback');
  });

  it('anchors recent windows to now and reports null recent success rate when none are recent', () => {
    const now = BASE_TIME - 10 * DAY_MS;
    const diverged = optimizeInboxAutonomy(
      baseInput({
        now,
        samples: [
          ...Array.from({ length: 8 }, (_, i) =>
            verifiedSample(i + 1, {
              recordedAt: BASE_TIME - (20 + i) * DAY_MS,
            }),
          ),
          ...Array.from({ length: 2 }, (_, i) =>
            verifiedSample(i + 9, {
              recordedAt: BASE_TIME - 12 * DAY_MS,
              outcome: 'unknown',
              verification: 'unverified',
              feedback: 'unknown',
            }),
          ),
        ],
      }),
    );
    expect(diverged).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      rollback: false,
      reason: 'recent_degradation',
      metrics: {
        recentSampleCount: 2,
        recentVerifiedSuccessRate: 0,
      },
    });

    const allOld = optimizeInboxAutonomy(
      baseInput({
        samples: verifiedSamples(5, {
          recordedAt: BASE_TIME - 10 * DAY_MS - HOUR_MS,
        }),
      }),
    );
    expect(allOld).toMatchObject({
      nextLevel: 'assisted',
      change: 'raise',
      metrics: {
        sampleCount: 5,
        recentSampleCount: 0,
        recentVerifiedSuccessRate: null,
        recentNegativeCount: 0,
      },
    });
  });

  it('clamps a candidate hardCeiling below authority and labels single candidates', () => {
    const lowerCeiling = selectionBase([
      makeCandidate('lower-ceiling', {
        hardCeiling: 'assisted',
        samples: verifiedSamples(5),
      }),
    ]);
    expect(lowerCeiling.selectionReason).toBe('single_candidate');
    expect(lowerCeiling.selected?.recommendation).toMatchObject({
      hardCeiling: 'assisted',
      nextLevel: 'assisted',
      change: 'raise',
    });
  });

  it('flags cost-only duplicate IDs as conflicts and averages per-group maximum cost', () => {
    const result = optimizeInboxAutonomy(
      baseInput({
        samples: [
          ...verifiedSamples(4, { cost: 0.1 }),
          verifiedSample(5, { cost: 0.1 }),
          verifiedSample(5, { cost: 0.2 }),
        ],
      }),
    );
    expect(result).toMatchObject({
      nextLevel: 'recommend',
      change: 'hold',
      rollback: false,
      metrics: {
        sampleCount: 5,
        verifiedSuccessCount: 4,
        conflictCount: 1,
        recentNegativeCount: 1,
        totalCost: 0.6,
        averageCost: 0.12,
      },
    });
    expect(result.reasonCodes).toEqual(
      expect.arrayContaining(['conflicting_feedback', 'recent_degradation']),
    );
  });

  it('falls back to default 4 when minVerifiedSuccesses is non-positive', () => {
    const result = optimizeInboxAutonomy(
      baseInput({
        thresholds: { minSamples: 1, minVerifiedSuccesses: 0 },
        samples: [verifiedSample(1)],
      }),
    );
    expect(result.change).toBe('hold');
    expect(result.reasonCodes).toContain('insufficient_samples');
    expect(result.nextLevel).toBe('recommend');
  });
});
