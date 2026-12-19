/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  detectPrTransitions,
  type PrWatchObservation,
} from './pr-watch-observation.js';
import type { PrTransitionType, PrWatchIdentity } from './pr-watch-store.js';

const PR: PrWatchIdentity = {
  host: 'github.com',
  repo: 'acme/app',
  number: 42,
};

const T1 = '2026-12-17T10:00:00.000Z';
const T2 = '2026-12-17T10:05:00.000Z';
const T3 = '2026-12-17T10:10:00.000Z';

const baselineComment = {
  id: 'IC_1',
  createdAt: '2026-12-17T09:50:00.000Z',
  author: 'alice',
};

function observation(
  overrides: Partial<PrWatchObservation> = {},
): PrWatchObservation {
  return {
    state: 'open',
    title: 'PR',
    headSha: 'aaa111',
    checks: 'passing',
    mergeable: 'mergeable',
    reviewDecision: 'review_required',
    unresolvedReviewThreads: 0,
    latestComment: null,
    ...overrides,
  };
}

describe('saturated recent-comment page baseline', () => {
  it('keeps the previous latestComment baseline while truncated and recovers the hidden human comment once the window clears', () => {
    const events = new Set<PrTransitionType>(['new_comment']);
    const baseline = detectPrTransitions(
      PR,
      undefined,
      observation({ latestComment: baselineComment }),
      T1,
      events,
    ).state;

    const noise = Array.from({ length: 50 }, (_, index) => ({
      id: `IC_noise_${index + 1}`,
      createdAt: `2026-12-17T10:0${Math.floor((index + 1) / 10)}:${String((index + 1) % 10).padStart(2, '0')}.000Z`,
      author: 'github-actions[bot]',
    }));
    const hiddenHuman = {
      id: 'IC_human',
      createdAt: '2026-12-17T10:03:00.000Z',
      author: 'reviewer-bob',
    };
    const truncated = detectPrTransitions(
      PR,
      baseline,
      observation({
        latestComment: noise.at(-1) ?? null,
        recentComments: noise,
        recentCommentsTruncated: true,
      }),
      T2,
      events,
    );
    expect(truncated.transitions).toEqual([]);
    expect(truncated.state.latestComment?.id).toBe('IC_1');
    expect(truncated.state.recentCommentsTruncated).toBe(true);

    const recovered = detectPrTransitions(
      PR,
      truncated.state,
      observation({
        latestComment: noise.at(-1) ?? null,
        recentComments: [baselineComment, hiddenHuman, ...noise.slice(0, 2)],
      }),
      T3,
      events,
    );
    expect(recovered.transitions).toHaveLength(1);
    expect(recovered.transitions[0]).toMatchObject({
      type: 'new_comment',
      sender: 'reviewer-bob',
      commentId: 'IC_human',
    });
    expect(recovered.state.latestComment?.id).toBe(noise.at(-1)?.id);
    expect(recovered.state.recentCommentsTruncated).toBeUndefined();
  });
});
