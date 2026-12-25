/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parsePrWatchState, type PrWatchState } from './pr-watch-store.js';

function minimalState(overrides: Partial<PrWatchState> = {}): PrWatchState {
  return {
    pr: {
      host: 'github.com',
      repo: 'QwenLM/qwen-code',
      number: 20556,
    },
    state: 'open',
    observedAt: '2026-12-21T00:00:00.000Z',
    headSha: 'a'.repeat(40),
    checks: 'passing',
    ...overrides,
  };
}

describe('parsePrWatchState review attribution fields', () => {
  it('validates and round-trips changesRequestedBy and unresolvedReviewThreadAuthors', () => {
    const valid = minimalState({
      reviewDecision: 'changes_requested',
      changesRequestedBy: ['qwen-code-review-bot', 'alice'],
      changesRequestedByTotal: 6,
      unresolvedReviewThreads: 13,
      unresolvedReviewThreadAuthors: [
        { author: 'qwen-code-review-bot', count: 11 },
        { author: 'alice', count: 2 },
      ],
      unresolvedReviewThreadAuthorsTotal: 6,
    });
    expect(parsePrWatchState(valid)).toEqual(valid);

    const observedEmptyBlockers = minimalState({ changesRequestedBy: [] });
    expect(parsePrWatchState(observedEmptyBlockers)).toEqual(
      observedEmptyBlockers,
    );
  });

  it('rejects malformed changesRequestedBy and unresolvedReviewThreadAuthors payloads', () => {
    expect(
      parsePrWatchState(
        minimalState({
          changesRequestedBy: ['a', 'b', 'c', 'd', 'e', 'f'],
        }),
      ),
    ).toBeNull();
    for (const badLogin of ['', 'x'.repeat(101), 'bad\nuser']) {
      expect(
        parsePrWatchState(minimalState({ changesRequestedBy: [badLogin] })),
      ).toBeNull();
    }
    for (const badTotal of [0, -1, 1.5, 10_001]) {
      expect(
        parsePrWatchState(minimalState({ changesRequestedByTotal: badTotal })),
      ).toBeNull();
    }

    // Thread authors require a positive unresolvedReviewThreads count.
    expect(
      parsePrWatchState(
        minimalState({
          unresolvedReviewThreadAuthors: [{ author: 'alice', count: 1 }],
        }),
      ),
    ).toBeNull();
    expect(
      parsePrWatchState(
        minimalState({
          unresolvedReviewThreadAuthorsTotal: 6,
        }),
      ),
    ).toBeNull();
    expect(
      parsePrWatchState(
        minimalState({
          unresolvedReviewThreads: 2,
          unresolvedReviewThreadAuthors: [],
        }),
      ),
    ).toBeNull();
    expect(
      parsePrWatchState(
        minimalState({
          unresolvedReviewThreads: 6,
          unresolvedReviewThreadAuthors: [
            { author: 'a', count: 1 },
            { author: 'b', count: 1 },
            { author: 'c', count: 1 },
            { author: 'd', count: 1 },
            { author: 'e', count: 1 },
            { author: 'f', count: 1 },
          ],
        }),
      ),
    ).toBeNull();
    expect(
      parsePrWatchState(
        minimalState({
          unresolvedReviewThreads: 2,
          unresolvedReviewThreadAuthors: [{ author: 'alice', count: 0 }],
        }),
      ),
    ).toBeNull();
    expect(
      parsePrWatchState(
        minimalState({
          unresolvedReviewThreads: 2,
          unresolvedReviewThreadAuthors: [{ author: 'bad\nuser', count: 1 }],
        }),
      ),
    ).toBeNull();
    expect(
      parsePrWatchState(
        minimalState({
          unresolvedReviewThreads: 2,
          unresolvedReviewThreadAuthors: [{ author: 'alice', count: 2 }],
          unresolvedReviewThreadAuthorsTotal: 0,
        }),
      ),
    ).toBeNull();
  });
});
