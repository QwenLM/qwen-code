/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parseGhPrCommentActivity } from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { detectPrTransitions } from './pr-watch-observation.js';
import type { PrTransitionType, PrWatchIdentity } from './pr-watch-store.js';

const PR: PrWatchIdentity = {
  host: 'github.com',
  repo: 'acme/app',
  number: 42,
};

const at = (second: number) =>
  new Date(Date.UTC(2026, 11, 17, 10, 0, second)).toISOString();

const node = (id: string, second: number, login: string) => ({
  id,
  createdAt: at(second),
  author: { login },
  body: 'comment',
});

function observe(comments: unknown[], reviews: unknown[]) {
  const activity = parseGhPrCommentActivity(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            comments: { nodes: comments },
            reviews: { nodes: reviews },
            reviewThreads: { pageInfo: { hasPreviousPage: false }, nodes: [] },
          },
        },
      },
    }),
  );
  return {
    state: 'open' as const,
    title: 'PR',
    headSha: 'aaa111',
    checks: 'passing' as const,
    mergeable: 'mergeable' as const,
    reviewDecision: 'review_required' as const,
    unresolvedReviewThreads: activity.unresolvedReviewThreads,
    latestComment: activity.latestComment ?? null,
    recentComments: activity.recentComments,
  };
}

describe('new_comment over a full comment query window', () => {
  it('surfaces a human comment followed by more than 50 noise comments in one poll', () => {
    const events = new Set<PrTransitionType>(['new_comment']);
    const baseline = detectPrTransitions(
      PR,
      undefined,
      observe([node('IC_base', 0, 'alice')], []),
      at(1),
      events,
    ).state;

    const noiseReviews = Array.from({ length: 6 }, (_, review) => ({
      id: `PRR_${review}`,
      state: 'COMMENTED',
      submittedAt: at(20 + review * 11),
      author: { login: 'review-bot[bot]' },
      body: 'automated review',
      comments: {
        nodes: Array.from({ length: 10 }, (_, inline) =>
          node(
            `PRRC_${review}_${inline}`,
            20 + review * 11 + inline + 1,
            'review-bot[bot]',
          ),
        ),
      },
    }));
    const observation = observe(
      [node('IC_base', 0, 'alice'), node('IC_human', 10, 'reviewer-bob')],
      noiseReviews,
    );
    expect(observation.recentComments).toHaveLength(2 + 6 * 11);

    const next = detectPrTransitions(
      PR,
      baseline,
      observation,
      at(120),
      events,
    );
    expect(next.transitions).toHaveLength(1);
    expect(next.transitions[0]).toMatchObject({
      type: 'new_comment',
      sender: 'reviewer-bob',
      commentId: 'IC_human',
    });
    expect(next.state.latestComment?.id).toBe('PRRC_5_9');
  });
});
