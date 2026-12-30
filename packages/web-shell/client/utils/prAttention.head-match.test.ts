/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import type { DaemonSessionPrActivity } from '@qwen-code/sdk/daemon';
import {
  hasFailingVerificationForHead,
  matchesHexShaPrefix,
  mergePrActivitySnapshots,
  mergeSameHeadPrActivity,
  type MergeablePrActivity,
} from './prAttention';
const HEAD_A = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const HEAD_B = 'f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5';
const T0 = '2026-12-19T10:00:00Z';
const T1 = '2026-12-19T10:05:00Z';
const activity = (
  overrides: Partial<MergeablePrActivity> = {},
): MergeablePrActivity => ({
  observedAt: T0,
  headSha: HEAD_A,
  ...overrides,
});
const failedVerification = {
  status: 'failed' as const,
  headSha: 'A1B2C3D',
  updatedAt: T0,
};
describe('matchesHexShaPrefix', () => {
  it('matches 7-64 hex prefixes case-insensitively and rejects invalid SHAs', () => {
    expect(matchesHexShaPrefix('A1B2C3D', HEAD_A)).toBe(true);
    expect(matchesHexShaPrefix(` ${HEAD_A.toUpperCase()} `, 'a1b2c3d')).toBe(
      true,
    );
    for (const value of ['a1b2c3', 'a'.repeat(65), 'zzzzzzz', '', undefined]) {
      expect(matchesHexShaPrefix(value, HEAD_A)).toBe(false);
    }
    expect(matchesHexShaPrefix(HEAD_B, HEAD_A)).toBe(false);
  });
});
describe('hasFailingVerificationForHead', () => {
  it('requires failed status and a current-head match, preferring the activity head', () => {
    const failed = (overrides: Partial<DaemonSessionPrActivity> = {}) =>
      activity({ verification: failedVerification, ...overrides });
    expect(hasFailingVerificationForHead(failed())).toBe(true);
    expect(
      hasFailingVerificationForHead(failed({ headSha: undefined }), HEAD_A),
    ).toBe(true);
    expect(hasFailingVerificationForHead(failed(), HEAD_B)).toBe(true);
    expect(
      hasFailingVerificationForHead(
        failed({
          verification: { ...failedVerification, headSha: HEAD_B.slice(0, 7) },
        }),
      ),
    ).toBe(false);
    expect(
      hasFailingVerificationForHead(
        failed({ verification: { ...failedVerification, status: 'running' } }),
      ),
    ).toBe(false);
    expect(hasFailingVerificationForHead(undefined, HEAD_A)).toBe(false);
  });
});
describe('mergeSameHeadPrActivity', () => {
  it('fills missing fields from the older same-head snapshot and prefers newer defined fields', () => {
    const merged = mergeSameHeadPrActivity(
      activity({ verification: failedVerification }),
      activity({
        observedAt: T1,
        checks: 'passing',
        unresolvedReviewThreads: 0,
      }),
    );
    expect(merged).toMatchObject({
      observedAt: T1,
      checks: 'passing',
      unresolvedReviewThreads: 0,
      verification: { status: 'failed' },
    });
    const tie = mergeSameHeadPrActivity(
      activity({ checks: 'passing', unresolvedReviewThreads: 0 }),
      activity({ checks: 'failing', verification: failedVerification }),
    );
    expect(tie).toMatchObject({
      checks: 'passing',
      headSha: HEAD_A,
      verification: { status: 'failed' },
    });
  });
  it('keeps the primary snapshot when heads tie and prefers the newer observedAt snapshot when heads differ', () => {
    const primary = activity({ headSha: HEAD_A });
    const fallback = activity({ headSha: HEAD_B });
    expect(mergeSameHeadPrActivity(primary, fallback)).toBe(primary);
    expect(
      mergeSameHeadPrActivity(primary, { ...fallback, observedAt: T1 }),
    ).toMatchObject({ headSha: HEAD_B });
    expect(mergeSameHeadPrActivity(undefined, fallback)).toBe(fallback);
    expect(mergeSameHeadPrActivity(primary, undefined)).toBe(primary);
  });
  it('resolves fresh binding snapshots over stale cache with newest verification and explicit clears', () => {
    const stale = activity({
      reviewDecision: 'approved',
      checks: 'passing',
      mergeable: 'mergeable',
    });
    const fresh = activity({
      observedAt: T1,
      reviewDecision: null,
      verification: { ...failedVerification, updatedAt: T1 },
    });
    expect(mergePrActivitySnapshots([fresh, stale])).toMatchObject({
      reviewDecision: null,
      checks: 'passing',
      mergeable: 'mergeable',
      verification: { status: 'failed', updatedAt: T1 },
    });
    expect(
      mergeSameHeadPrActivity(
        activity({
          observedAt: T1,
          verification: { ...failedVerification, updatedAt: T0 },
        }),
        activity({
          observedAt: T0,
          verification: {
            status: 'passed',
            headSha: HEAD_A.slice(0, 7),
            updatedAt: T1,
          },
        }),
      )?.verification?.status,
    ).toBe('passed');
    const cleared = activity({ reviewDecision: null });
    expect(
      mergeSameHeadPrActivity(activity({ reviewDecision: 'approved' }), cleared)
        ?.reviewDecision,
    ).toBeNull();
    const staleMarkers = activity({
      commentsObservedAt: T0,
      isDraft: true,
      mergeStateStatus: 'draft',
      unresolvedReviewThreads: 2,
      unresolvedReviewThreadsTruncated: true,
    });
    const t1 = (overrides: Partial<MergeablePrActivity>) =>
      activity({ observedAt: T1, commentsObservedAt: T1, ...overrides });
    const clearedFromMerge = mergePrActivitySnapshots([
      t1({ reviewDecision: 'approved', mergeStateStatus: 'clean' }),
      staleMarkers,
    ]);
    expect([
      clearedFromMerge?.isDraft,
      clearedFromMerge?.unresolvedReviewThreads,
      clearedFromMerge?.unresolvedReviewThreadsTruncated,
    ]).toEqual([false, undefined, undefined]);
    const threeWay = mergePrActivitySnapshots([
      t1({
        isDraft: false,
        unresolvedReviewThreads: 0,
        unresolvedReviewThreadsTruncated: false,
      }),
      t1({ unresolvedReviewThreadsTruncated: true }),
      staleMarkers,
    ]);
    expect([
      threeWay?.isDraft,
      threeWay?.unresolvedReviewThreadsTruncated,
    ]).toEqual([false, undefined]);
    expect(
      mergeSameHeadPrActivity(
        activity({
          observedAt: '2026-12-19T10:10:00Z',
          commentsObservedAt: T0,
          unresolvedReviewThreads: 0,
          unresolvedReviewThreadsTruncated: false,
        }),
        t1({
          unresolvedReviewThreads: 3,
          unresolvedReviewThreadsTruncated: true,
        }),
      ),
    ).toMatchObject({
      commentsObservedAt: T1,
      unresolvedReviewThreads: 3,
      unresolvedReviewThreadsTruncated: true,
    });
  });
});
