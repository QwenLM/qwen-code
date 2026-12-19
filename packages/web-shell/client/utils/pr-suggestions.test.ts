/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSessionPrActivity } from '@qwen-code/sdk/daemon';
import { derivePrAttention } from './prAttention';
import { prSuggestions } from './pr-suggestions';

const observedAt = '2026-12-16T10:00:00Z';
const stale = '2026-12-16T09:55:00Z';

function attention(activity: Partial<DaemonSessionPrActivity> = {}) {
  return derivePrAttention(undefined, {
    number: 1,
    url: 'https://github.com/owner/repo/pull/1',
    state: 'open',
    activity: { observedAt, commentsObservedAt: observedAt, ...activity },
  });
}

describe('prSuggestions', () => {
  it('ignores unknown mergeability, pending checks and review requirements', () => {
    const state = attention({
      mergeable: 'unknown',
      mergeStateStatus: 'dirty',
      checks: 'pending',
      reviewDecision: 'review_required',
    });
    expect(prSuggestions(state, false)).toEqual([]);
  });

  it('does not infer failure from old check names or a head update', () => {
    const state = attention({
      checks: 'passing',
      failingChecks: ['old build'],
      reviewDecision: 'approved',
      mergeStateStatus: 'clean',
    });
    expect(prSuggestions({ ...state, hasRemoteUpdate: true }, false)).toEqual(
      [],
    );
  });

  it('offers only a read-only action for a fresh comment alone', () => {
    const state = { ...attention(), hasNewComment: true };
    expect(prSuggestions(state, false)).toEqual(['comment']);
    expect(prSuggestions(state, true)).toEqual([]);
  });

  it('ignores stale comments and threads without masking current CI', () => {
    const state = {
      ...attention({ commentsObservedAt: stale, unresolvedReviewThreads: 2 }),
      hasNewComment: true,
    };
    expect(prSuggestions(state, false)).toEqual([]);
    expect(prSuggestions({ ...state, hasFailingCi: true }, false)).toEqual([
      'ci',
      'analyze',
      'deep',
    ]);
  });

  it.each([
    ['conflict', attention({ mergeable: 'conflicting' })],
    ['ci', attention({ checks: 'failing' })],
    [
      'verification',
      attention({
        headSha: 'abcdef1234567890abcdef1234567890abcdef12',
        verification: {
          status: 'failed',
          headSha: 'abcdef1',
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
        headSha: 'abcdef1234567890abcdef1234567890abcdef12',
        checks: 'failing',
        verification: {
          status: 'failed',
          headSha: 'abcdef1',
          updatedAt: observedAt,
        },
      }),
    ],
    [
      'all',
      {
        ...attention({
          headSha: 'abcdef1234567890abcdef1234567890abcdef12',
          verification: {
            status: 'failed',
            headSha: 'abcdef1',
            updatedAt: observedAt,
          },
        }),
        hasNewComment: true,
      },
    ],
    ['all', { ...attention({ checks: 'failing' }), hasNewComment: true }],
  ] as const)(
    'orders %s before analysis and deep verification (case %#)',
    (kind, state) => {
      expect(prSuggestions(state, false)).toEqual([kind, 'analyze', 'deep']);
      expect(prSuggestions(state, true)).toEqual([]);
    },
  );

  it('ignores stale-head or non-failed verification statuses', () => {
    const staleHead = attention({
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      verification: {
        status: 'failed',
        headSha: '1111111',
        updatedAt: observedAt,
      },
    });
    const passed = attention({
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      verification: {
        status: 'passed',
        headSha: 'abcdef1',
        updatedAt: observedAt,
      },
    });
    expect(prSuggestions(staleHead, false)).toEqual([]);
    expect(prSuggestions(passed, false)).toEqual([]);
  });
});
