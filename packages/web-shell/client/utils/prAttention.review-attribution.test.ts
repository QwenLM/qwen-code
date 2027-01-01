/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { describe, expect, it } from 'vitest';
import {
  derivePrAttention,
  mergeSameHeadPrActivity,
  type MergeablePrActivity,
} from './prAttention';

function pr(overrides: Partial<DaemonSessionPrInfo> = {}): DaemonSessionPrInfo {
  return {
    number: 20556,
    url: 'https://github.com/QwenLM/qwen-code/pull/20556',
    state: 'open',
    ...overrides,
  };
}

describe('derivePrAttention review attribution signals', () => {
  it('exposes changesRequestedBy only when reviewDecision is changes_requested', () => {
    const activity = {
      observedAt: '2026-12-21T02:41:50Z',
      commentsObservedAt: '2026-12-21T02:41:50Z',
      reviewDecision: 'changes_requested' as const,
      changesRequestedBy: ['qwen-code-review-bot', 'alice'],
      changesRequestedByTotal: 6,
    };
    const active = derivePrAttention('s-1', pr({ activity }));
    expect(active.changesRequestedBy).toEqual([
      'qwen-code-review-bot',
      'alice',
    ]);
    expect(active.changesRequestedByCount).toBe(6);

    const approved = derivePrAttention(
      's-1',
      pr({ activity: { ...activity, reviewDecision: 'approved' } }),
    );
    expect(approved.changesRequestedBy).toEqual([]);
    expect(approved.changesRequestedByCount).toBe(0);

    const reviewRequired = derivePrAttention(
      's-1',
      pr({ activity: { ...activity, reviewDecision: 'review_required' } }),
    );
    expect(reviewRequired.changesRequestedBy).toEqual([]);
    expect(reviewRequired.changesRequestedByCount).toBe(0);

    const undecided = derivePrAttention(
      's-1',
      pr({
        activity: {
          observedAt: activity.observedAt,
          commentsObservedAt: activity.commentsObservedAt,
          changesRequestedBy: activity.changesRequestedBy,
          changesRequestedByTotal: activity.changesRequestedByTotal,
        },
      }),
    );
    expect(undecided.changesRequestedBy).toEqual([]);
    expect(undecided.changesRequestedByCount).toBe(0);

    const merged = derivePrAttention('s-1', pr({ state: 'merged', activity }));
    expect(merged.changesRequestedBy).toEqual([]);
    expect(merged.changesRequestedByCount).toBe(0);
  });

  it('exposes unresolvedReviewThreadAuthors only when unresolvedReviewThreadsCount > 0', () => {
    const withThreads = derivePrAttention(
      's-2',
      pr({
        activity: {
          observedAt: '2026-12-21T02:41:50Z',
          commentsObservedAt: '2026-12-21T02:41:50Z',
          unresolvedReviewThreads: 13,
          unresolvedReviewThreadAuthors: [
            { author: 'qwen-code-review-bot', count: 11 },
            { author: 'alice', count: 2 },
          ],
          unresolvedReviewThreadAuthorsTotal: 6,
        },
      }),
    );
    expect(withThreads.unresolvedReviewThreadAuthors).toEqual([
      { author: 'qwen-code-review-bot', count: 11 },
      { author: 'alice', count: 2 },
    ]);
    expect(withThreads.unresolvedReviewThreadAuthorsCount).toBe(6);

    const withoutThreads = derivePrAttention(
      's-2',
      pr({
        activity: {
          observedAt: '2026-12-21T02:41:50Z',
          commentsObservedAt: '2026-12-21T02:41:50Z',
          unresolvedReviewThreadAuthors: [{ author: 'alice', count: 1 }],
          unresolvedReviewThreadAuthorsTotal: 2,
        },
      }),
    );
    expect(withoutThreads.unresolvedReviewThreadAuthors).toEqual([]);
    expect(withoutThreads.unresolvedReviewThreadAuthorsCount).toBe(0);
  });
});

describe('mergeSameHeadPrActivity comment-derived attribution slice', () => {
  const HEAD = 'a'.repeat(40);
  const T0 = '2026-12-21T02:00:00Z';
  const T1 = '2026-12-21T02:10:00Z';
  const at = (
    overrides: Partial<MergeablePrActivity> = {},
  ): MergeablePrActivity => ({ observedAt: T0, headSha: HEAD, ...overrides });

  it('restores the whole comment-derived slice from the snapshot with newer commentsObservedAt', () => {
    const staleComments = at({
      observedAt: T1,
      commentsObservedAt: T0,
      approvedBy: ['stale-approver'],
      approvedByTotal: 2,
      changesRequestedBy: ['stale-blocker'],
      changesRequestedByTotal: 2,
      unresolvedReviewThreads: 1,
      unresolvedReviewThreadAuthors: [{ author: 'stale', count: 1 }],
      unresolvedReviewThreadAuthorsTotal: 2,
      latestComment: { id: 'IC_old', createdAt: T0 },
    });
    const freshComments = at({
      observedAt: T0,
      commentsObservedAt: T1,
      approvedBy: [],
      changesRequestedBy: ['qwen-code-review-bot'],
      changesRequestedByTotal: 6,
      unresolvedReviewThreads: 13,
      unresolvedReviewThreadsTruncated: true,
      unresolvedReviewThreadAuthors: [
        { author: 'qwen-code-review-bot', count: 11 },
        { author: 'alice', count: 2 },
      ],
      unresolvedReviewThreadAuthorsTotal: 6,
      latestComment: { id: 'IC_new', createdAt: T1 },
    });

    const merged = mergeSameHeadPrActivity(staleComments, freshComments);
    expect(merged).toMatchObject({
      observedAt: T1,
      commentsObservedAt: T1,
      approvedBy: [],
      changesRequestedBy: ['qwen-code-review-bot'],
      changesRequestedByTotal: 6,
      unresolvedReviewThreads: 13,
      unresolvedReviewThreadsTruncated: true,
      unresolvedReviewThreadAuthors: [
        { author: 'qwen-code-review-bot', count: 11 },
        { author: 'alice', count: 2 },
      ],
      unresolvedReviewThreadAuthorsTotal: 6,
      latestComment: { id: 'IC_new', createdAt: T1 },
    });
    expect(merged?.approvedByTotal).toBeUndefined();
  });

  it('clears stale attribution when the newer comment snapshot omits it', () => {
    const stale = at({
      observedAt: T0,
      commentsObservedAt: T0,
      approvedBy: ['stale-approver'],
      approvedByTotal: 2,
      changesRequestedBy: ['stale-blocker'],
      changesRequestedByTotal: 3,
      unresolvedReviewThreads: 2,
      unresolvedReviewThreadsTruncated: true,
      unresolvedReviewThreadAuthors: [{ author: 'stale', count: 2 }],
      unresolvedReviewThreadAuthorsTotal: 2,
      latestComment: { id: 'IC_old', createdAt: T0 },
    });
    const fresh = at({ observedAt: T1, commentsObservedAt: T1 });

    const merged = mergeSameHeadPrActivity(fresh, stale);
    expect(merged).toBeDefined();
    expect(merged?.commentsObservedAt).toBe(T1);
    expect(merged?.approvedBy).toBeUndefined();
    expect(merged?.approvedByTotal).toBeUndefined();
    expect(merged?.changesRequestedBy).toBeUndefined();
    expect(merged?.changesRequestedByTotal).toBeUndefined();
    expect(merged?.unresolvedReviewThreads).toBeUndefined();
    expect(merged?.unresolvedReviewThreadsTruncated).toBeUndefined();
    expect(merged?.unresolvedReviewThreadAuthors).toBeUndefined();
    expect(merged?.unresolvedReviewThreadAuthorsTotal).toBeUndefined();
    expect(merged?.latestComment).toBeUndefined();
  });

  it('drops stale thread authors when equal-stamp overlay zeroes or changes unresolvedReviewThreads without authors', () => {
    const withAuthors = at({
      observedAt: T1,
      commentsObservedAt: T1,
      unresolvedReviewThreads: 2,
      unresolvedReviewThreadAuthors: [{ author: 'alice', count: 2 }],
      unresolvedReviewThreadAuthorsTotal: 2,
    });
    const zeroOverlay = at({
      observedAt: T1,
      commentsObservedAt: T1,
      unresolvedReviewThreads: 0,
    });
    const zeroMerged = mergeSameHeadPrActivity(zeroOverlay, withAuthors);
    expect(zeroMerged?.unresolvedReviewThreads).toBe(0);
    expect(zeroMerged?.unresolvedReviewThreadAuthors).toBeUndefined();
    expect(zeroMerged?.unresolvedReviewThreadAuthorsTotal).toBeUndefined();

    const sameCountOverlay = at({
      observedAt: T1,
      commentsObservedAt: T1,
      unresolvedReviewThreads: 2,
    });
    const sameMerged = mergeSameHeadPrActivity(sameCountOverlay, withAuthors);
    expect(sameMerged?.unresolvedReviewThreadAuthors).toEqual([
      { author: 'alice', count: 2 },
    ]);
    expect(sameMerged?.unresolvedReviewThreadAuthorsTotal).toBe(2);

    const changedCountOverlay = at({
      observedAt: T1,
      commentsObservedAt: T1,
      unresolvedReviewThreads: 5,
    });
    const changedMerged = mergeSameHeadPrActivity(
      changedCountOverlay,
      withAuthors,
    );
    expect(changedMerged?.unresolvedReviewThreads).toBe(5);
    expect(changedMerged?.unresolvedReviewThreadAuthors).toBeUndefined();
    expect(changedMerged?.unresolvedReviewThreadAuthorsTotal).toBeUndefined();
  });
});
