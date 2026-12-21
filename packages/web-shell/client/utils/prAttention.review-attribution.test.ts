/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { describe, expect, it } from 'vitest';
import { derivePrAttention } from './prAttention';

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
