/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSessionPrActivity } from '@qwen-code/sdk/daemon';
import { derivePrAttention } from './prAttention';
import { derivePrSuggestionPlan, isNoisePrComment } from './pr-suggestions';

const headSha = 'a'.repeat(40);
const observedAt = '2026-12-16T10:00:00Z';
const stale = '2026-12-16T09:55:00Z';

function attention(activity: Partial<DaemonSessionPrActivity> = {}) {
  return derivePrAttention(undefined, {
    number: 1,
    url: 'https://github.com/owner/repo/pull/1',
    state: 'open',
    activity: {
      headSha,
      observedAt,
      commentsObservedAt: observedAt,
      ...activity,
    },
  });
}

describe('derivePrSuggestionPlan', () => {
  it('ignores unknown mergeability, pending checks and review requirements', () => {
    const state = attention({
      mergeable: 'unknown',
      mergeStateStatus: 'dirty',
      checks: 'pending',
      reviewDecision: 'review_required',
    });
    expect(derivePrSuggestionPlan(state, false).kinds).toEqual([]);
  });

  it('does not infer failure from old check names or a head update', () => {
    const state = attention({
      checks: 'passing',
      failingChecks: ['old build'],
      reviewDecision: 'approved',
      mergeStateStatus: 'clean',
    });
    expect(
      derivePrSuggestionPlan({ ...state, hasRemoteUpdate: true }, false).kinds,
    ).toEqual([]);
  });

  it('offers only a read-only action for a fresh human comment alone', () => {
    const state = {
      ...attention({
        latestComment: {
          id: 'c1',
          createdAt: observedAt,
          author: 'alice',
          excerpt: 'Please check edge case',
        },
      }),
      hasNewComment: true,
    };
    expect(derivePrSuggestionPlan(state, false)).toEqual({
      kinds: ['comment'],
      reasons: [{ kind: 'comment', author: 'alice' }],
    });
    expect(derivePrSuggestionPlan(state, true).kinds).toEqual([]);
  });

  it('filters automated bot and release notification comments', () => {
    for (const comment of [
      { id: 'b1', createdAt: observedAt, author: 'github-actions[bot]' },
      { id: 'b2', createdAt: observedAt, author: 'qwen-code-bot' },
      { id: 'b3', createdAt: observedAt, author: 'qwen-code-review-bot' },
      { id: 'b4', createdAt: observedAt, author: 'codecov[bot]' },
      {
        id: 'b5',
        createdAt: observedAt,
        author: 'release-user',
        excerpt: 'Released in v0.30.5',
      },
    ]) {
      expect(isNoisePrComment(comment)).toBe(true);
      const state = {
        ...attention({ latestComment: comment }),
        hasNewComment: true,
      };
      expect(derivePrSuggestionPlan(state, false).kinds).toEqual([]);
    }
    expect(
      isNoisePrComment({
        id: 'h1',
        createdAt: observedAt,
        author: 'reviewer',
        excerpt: 'Could we rename this helper?',
      }),
    ).toBe(false);
    expect(isNoisePrComment(undefined)).toBe(false);
  });

  it('ignores stale comments and threads without masking current CI', () => {
    const state = {
      ...attention({ commentsObservedAt: stale, unresolvedReviewThreads: 2 }),
      hasNewComment: true,
    };
    expect(derivePrSuggestionPlan(state, false).kinds).toEqual([]);
    expect(
      derivePrSuggestionPlan({ ...state, hasFailingCi: true }, false).kinds,
    ).toEqual(['ci', 'analyze', 'deep']);
  });

  it('surfaces verification failures and findings matching the current head', () => {
    const failed = attention({
      verification: {
        status: 'failed',
        reason: 'blocked',
        headSha,
        updatedAt: observedAt,
      },
    });
    expect(derivePrSuggestionPlan(failed, false)).toEqual({
      kinds: ['verify', 'analyze', 'deep'],
      reasons: [{ kind: 'verify', status: 'failed', reason: 'blocked' }],
    });

    const findings = attention({
      verification: {
        status: 'passed_with_findings',
        reason: 'findings',
        headSha: headSha.slice(0, 12),
        updatedAt: observedAt,
      },
    });
    expect(derivePrSuggestionPlan(findings, false)).toEqual({
      kinds: ['verify', 'analyze', 'deep'],
      reasons: [{ kind: 'verify', status: 'findings', reason: 'findings' }],
    });

    for (const ignored of [
      attention({
        verification: {
          status: 'failed',
          headSha: 'f'.repeat(40),
          updatedAt: observedAt,
        },
      }),
      attention({
        verification: {
          status: 'passed',
          reason: 'merge_ready',
          headSha,
          updatedAt: observedAt,
        },
      }),
      attention({
        verification: {
          status: 'running',
          headSha,
          updatedAt: observedAt,
        },
      }),
      attention({
        verification: {
          status: 'inconclusive',
          headSha,
          updatedAt: observedAt,
        },
      }),
    ]) {
      expect(derivePrSuggestionPlan(ignored, false).kinds).toEqual([]);
    }
  });

  it('downgrades procedural changes_requested while CI is pending and zero fresh threads exist', () => {
    const procedural = attention({
      reviewDecision: 'changes_requested',
      checks: 'pending',
      unresolvedReviewThreads: 0,
    });
    expect(derivePrSuggestionPlan(procedural, false)).toEqual({
      kinds: ['analyze'],
      reasons: [{ kind: 'changes', threads: 0, pendingCi: true }],
    });

    const withThreads = attention({
      reviewDecision: 'changes_requested',
      checks: 'pending',
      unresolvedReviewThreads: 2,
    });
    expect(derivePrSuggestionPlan(withThreads, false).kinds).toEqual([
      'changes',
      'analyze',
      'deep',
    ]);

    const staleComments = attention({
      reviewDecision: 'changes_requested',
      checks: 'pending',
      commentsObservedAt: stale,
      unresolvedReviewThreads: 0,
    });
    expect(derivePrSuggestionPlan(staleComments, false).kinds).toEqual([
      'changes',
      'analyze',
      'deep',
    ]);

    const settledCi = attention({
      reviewDecision: 'changes_requested',
      checks: 'passing',
      unresolvedReviewThreads: 0,
    });
    expect(derivePrSuggestionPlan(settledCi, false).kinds).toEqual([
      'changes',
      'analyze',
      'deep',
    ]);
  });

  it('offers behind-base sync only when clean and CI is not pending', () => {
    const behind = attention({
      mergeable: 'mergeable',
      mergeStateStatus: 'behind',
      checks: 'passing',
    });
    expect(derivePrSuggestionPlan(behind, false)).toEqual({
      kinds: ['behind'],
      reasons: [{ kind: 'behind' }],
    });
    expect(derivePrSuggestionPlan(behind, true).kinds).toEqual([]);

    const behindPending = attention({
      mergeable: 'mergeable',
      mergeStateStatus: 'behind',
      checks: 'pending',
    });
    expect(derivePrSuggestionPlan(behindPending, false).kinds).toEqual([]);

    const behindWithCiFailure = attention({
      mergeable: 'mergeable',
      mergeStateStatus: 'behind',
      checks: 'failing',
    });
    expect(derivePrSuggestionPlan(behindWithCiFailure, false).kinds).toEqual([
      'ci',
      'analyze',
      'deep',
    ]);
  });

  it.each([
    ['conflict', attention({ mergeable: 'conflicting' })],
    ['ci', attention({ checks: 'failing', failingChecks: ['Linux build'] })],
    [
      'verify',
      attention({
        verification: {
          status: 'failed',
          headSha: headSha.slice(0, 7),
          updatedAt: observedAt,
        },
      }),
    ],
    ['review', attention({ unresolvedReviewThreads: 2 })],
    [
      'changes',
      attention({
        reviewDecision: 'changes_requested',
        commentsObservedAt: stale,
      }),
    ],
    [
      'changes',
      attention({
        reviewDecision: 'changes_requested',
        unresolvedReviewThreads: 1,
      }),
    ],
    ['all', attention({ mergeable: 'conflicting', checks: 'failing' })],
    [
      'all',
      attention({
        checks: 'failing',
        verification: {
          status: 'failed',
          headSha,
          updatedAt: observedAt,
        },
      }),
    ],
    ['all', { ...attention({ checks: 'failing' }), hasNewComment: true }],
  ] as const)(
    'orders %s before analysis and deep verification (case %#)',
    (kind, state) => {
      expect(derivePrSuggestionPlan(state, false).kinds).toEqual([
        kind,
        'analyze',
        'deep',
      ]);
      expect(derivePrSuggestionPlan(state, true).kinds).toEqual([]);
    },
  );

  it('ignores stale-head or non-failed verification statuses', () => {
    const headSha = 'abcdef1234567890abcdef1234567890abcdef12';
    for (const verification of [
      { status: 'failed' as const, headSha: '1111111', updatedAt: observedAt },
      { status: 'passed' as const, headSha: 'abcdef1', updatedAt: observedAt },
    ]) {
      expect(
        derivePrSuggestionPlan(attention({ headSha, verification }), false)
          .kinds,
      ).toEqual([]);
    }
  });
});
