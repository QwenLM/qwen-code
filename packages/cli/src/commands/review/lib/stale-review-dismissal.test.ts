/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { ReviewThread } from './thread-lifecycle.js';

const ghMock = vi.hoisted(() => vi.fn((..._args: string[]) => ''));
const ghWithInputMock = vi.hoisted(() =>
  vi.fn((_input: string, ..._args: string[]) => ''),
);

vi.mock('./gh.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./gh.js')>();
  return {
    ...actual,
    gh: ghMock,
    ghWithInput: ghWithInputMock,
  };
});

const {
  dismissPullRequestReview,
  fetchPullRequestReviews,
  findOwnOpenCriticalThreads,
  formatStaleDismissalMessage,
  isEligibleForStaleReviewDismissal,
  isOwnReviewPipelineReview,
  selectStaleOwnReviewsToDismiss,
  trailingReviewLedger,
} = await import('./stale-review-dismissal.js');

const BASE_ELIGIBLE = {
  event: 'COMMENT',
  baseEvent: 'APPROVE',
  cappedBy: [] as string[],
  scopeUnproven: false,
  dimensionGapsAreDepthOnly: true,
  aoneWrite: false,
  commentOnly: false,
};

function ledgerBody(round: number, withFooter = true): string {
  const footer = withFooter
    ? '\n\n_— qwen3.7-max via Qwen Code /review (v0.30.0)_'
    : '';
  return `Blocking findings follow.${footer}\n\n<!-- qwen-review-ledger {"v":1,"round":${round},"findings":[]} -->`;
}

function makeThread(over: Partial<ReviewThread> = {}): ReviewThread {
  return {
    threadId: 'T1',
    isResolved: false,
    rootCommentId: 1001,
    rootAuthor: 'qwen-code-review-bot',
    rootCreatedAt: '2026-12-12T00:00:00Z',
    rootBody: '**[Critical]** R1-1: missing null check',
    ...over,
  };
}

beforeEach(() => {
  ghMock.mockReset();
  ghWithInputMock.mockReset();
});

describe('isEligibleForStaleReviewDismissal', () => {
  it('allows clean COMMENT verdicts including CI downgrades, Suggestions-only, and depth-only dimension caps', () => {
    expect(isEligibleForStaleReviewDismissal(BASE_ELIGIBLE)).toBe(true);
    expect(
      isEligibleForStaleReviewDismissal({
        ...BASE_ELIGIBLE,
        baseEvent: 'COMMENT',
      }),
    ).toBe(true);
    expect(
      isEligibleForStaleReviewDismissal({
        ...BASE_ELIGIBLE,
        cappedBy: ['unreviewed-dimension'],
        dimensionGapsAreDepthOnly: true,
      }),
    ).toBe(true);
  });

  it('refuses non-COMMENT events, Aone targets, and --comment-only runs', () => {
    expect(
      isEligibleForStaleReviewDismissal({
        ...BASE_ELIGIBLE,
        event: 'APPROVE',
      }),
    ).toBe(false);
    expect(
      isEligibleForStaleReviewDismissal({
        ...BASE_ELIGIBLE,
        event: 'REQUEST_CHANGES',
        baseEvent: 'REQUEST_CHANGES',
      }),
    ).toBe(false);
    expect(
      isEligibleForStaleReviewDismissal({
        ...BASE_ELIGIBLE,
        aoneWrite: true,
      }),
    ).toBe(false);
    expect(
      isEligibleForStaleReviewDismissal({
        ...BASE_ELIGIBLE,
        commentOnly: true,
      }),
    ).toBe(false);
  });

  it('refuses softened REQUEST_CHANGES and any unknown baseEvent', () => {
    expect(
      isEligibleForStaleReviewDismissal({
        ...BASE_ELIGIBLE,
        event: 'COMMENT',
        baseEvent: 'REQUEST_CHANGES',
      }),
    ).toBe(false);
    expect(
      isEligibleForStaleReviewDismissal({
        ...BASE_ELIGIBLE,
        event: 'COMMENT',
        baseEvent: 'UNKNOWN',
      }),
    ).toBe(false);
  });

  it.each([
    ['cannot-tell-existing-critical'],
    ['chunk-nobody-read'],
    ['uncoverable-chunk'],
    ['context-unavailable'],
    ['unlicensed-deferral'],
    ['criticals-unverified'],
    ['findings-unverified-at-compose'],
  ])('refuses when capped by %s', (cap) => {
    expect(
      isEligibleForStaleReviewDismissal({
        ...BASE_ELIGIBLE,
        cappedBy: [cap],
      }),
    ).toBe(false);
  });

  it('refuses when scopeUnproven is true or dimension gaps are not depth-only', () => {
    expect(
      isEligibleForStaleReviewDismissal({
        ...BASE_ELIGIBLE,
        scopeUnproven: true,
      }),
    ).toBe(false);
    expect(
      isEligibleForStaleReviewDismissal({
        ...BASE_ELIGIBLE,
        cappedBy: ['unreviewed-dimension'],
        dimensionGapsAreDepthOnly: false,
      }),
    ).toBe(false);
  });
});

describe('isOwnReviewPipelineReview & trailingReviewLedger', () => {
  it('recognizes ledger-bearing /review bodies (attribution on and off) and trailing whitespace', () => {
    expect(isOwnReviewPipelineReview(ledgerBody(8, true))).toBe(true);
    expect(isOwnReviewPipelineReview(`${ledgerBody(8, false)}  \n\n`)).toBe(
      true,
    );
    expect(trailingReviewLedger(ledgerBody(8, false))?.round).toBe(8);
  });

  it('recognizes pre-ledger /review bodies via canonical trailing footer', () => {
    const preLedger =
      'Blocking findings follow.\n\n_— qwen3.7-max via Qwen Code /review (v0.21.0)_';
    expect(trailingReviewLedger(preLedger)).toBeNull();
    expect(isOwnReviewPipelineReview(preLedger)).toBe(true);
  });

  it('rejects /triage prose, plain mentions, and quoted ledgers or footers', () => {
    expect(isOwnReviewPipelineReview('')).toBe(false);
    expect(isOwnReviewPipelineReview(null)).toBe(false);
    expect(isOwnReviewPipelineReview(undefined)).toBe(false);
    expect(
      isOwnReviewPipelineReview('Needs some rethinking — see my notes above.'),
    ).toBe(false);
    expect(
      isOwnReviewPipelineReview(
        'Please re-run via Qwen Code /review after addressing triage items.',
      ),
    ).toBe(false);
    const fencedFooter = [
      'Triage noted this output:',
      '```markdown',
      '_— qwen3.7-max via Qwen Code /review (v0.30.0)_',
      '```',
    ].join('\n');
    expect(isOwnReviewPipelineReview(fencedFooter)).toBe(false);
    const quotedLedger = [
      'Triage quoted a prior ledger:',
      '```html',
      '<!-- qwen-review-ledger {"v":1,"round":3,"findings":[]} -->',
      '```',
      'Still needs changes.',
    ].join('\n');
    expect(trailingReviewLedger(quotedLedger)).toBeNull();
    expect(isOwnReviewPipelineReview(quotedLedger)).toBe(false);
    const ledgerThenProse = `${ledgerBody(3, false)}\nStill waiting on triage.`;
    expect(trailingReviewLedger(ledgerThenProse)).toBeNull();
    expect(isOwnReviewPipelineReview(ledgerThenProse)).toBe(false);
    const unclosedFenceLedger = [
      'Triage excerpt:',
      '```html',
      '<!-- qwen-review-ledger {"v":1,"round":3,"findings":[]} -->',
    ].join('\n');
    expect(trailingReviewLedger(unclosedFenceLedger)).toBeNull();
    expect(isOwnReviewPipelineReview(unclosedFenceLedger)).toBe(false);
    const indentedCodeLedger =
      'Triage excerpt:\n\n    <!-- qwen-review-ledger {"v":1,"round":3,"findings":[]} -->';
    expect(trailingReviewLedger(indentedCodeLedger)).toBeNull();
    expect(isOwnReviewPipelineReview(indentedCodeLedger)).toBe(false);
  });
});

describe('selectStaleOwnReviewsToDismiss', () => {
  it('selects all older own /review CHANGES_REQUESTED reviews and preserves foreign, /triage, non-blocking, and concurrent reviews', () => {
    const reviews = [
      {
        id: 1,
        author: 'qwen-code-review-bot',
        state: 'CHANGES_REQUESTED',
        body: 'Needs some rethinking — see my notes above.',
      },
      {
        id: 2,
        author: 'Qwen-Code-Review-Bot',
        state: 'CHANGES_REQUESTED',
        body: ledgerBody(1, true),
      },
      {
        id: 7,
        author: 'qwen-code-review-bot',
        state: 'DISMISSED',
        body: ledgerBody(2, true),
      },
      {
        id: 19,
        author: 'qwen-code-review-bot',
        state: 'CHANGES_REQUESTED',
        body: ledgerBody(7, false),
      },
      {
        id: 22,
        author: 'qwen-code-review-bot',
        state: 'CHANGES_REQUESTED',
        body: 'Legacy blocker.\n\n_— qwen3.7-max via Qwen Code /review (v0.19.0)_',
      },
      {
        id: 22,
        author: 'qwen-code-review-bot',
        state: 'CHANGES_REQUESTED',
        body: 'Legacy blocker.\n\n_— qwen3.7-max via Qwen Code /review (v0.19.0)_',
      },
      {
        id: 28,
        author: 'yiliang114',
        state: 'CHANGES_REQUESTED',
        body: ledgerBody(8, true),
      },
      {
        id: 35,
        author: 'qwen-code-review-bot',
        state: 'COMMENTED',
        body: ledgerBody(13, true),
      },
      {
        id: 40,
        author: 'qwen-code-review-bot',
        state: 'CHANGES_REQUESTED',
        body: ledgerBody(14, true),
      },
      {
        id: 50,
        author: 'qwen-code-review-bot',
        state: 'CHANGES_REQUESTED',
        body: ledgerBody(9, true),
      },
    ];

    const selected = selectStaleOwnReviewsToDismiss(
      reviews,
      'qwen-code-review-bot',
      { excludeReviewId: 50, currentRound: 14 },
    );
    expect(selected.map((r) => r.id)).toEqual([2, 19, 22]);
  });

  it('returns empty when login is blank', () => {
    expect(
      selectStaleOwnReviewsToDismiss(
        [
          {
            id: 2,
            author: '',
            state: 'CHANGES_REQUESTED',
            body: ledgerBody(1, true),
          },
        ],
        '   ',
      ),
    ).toEqual([]);
  });
});

describe('findOwnOpenCriticalThreads', () => {
  it('detects unresolved own Critical threads (attribution on and off) while ignoring resolved, Suggestion, and foreign threads', () => {
    const threads: ReviewThread[] = [
      makeThread({
        threadId: 'T-open-crit-on',
        rootBody: '**[Critical]** R1-1: race condition',
      }),
      makeThread({
        threadId: 'T-open-crit-off',
        rootBody: 'R1-2: race condition\n\n<!-- qwen-review critical -->',
      }),
      makeThread({
        threadId: 'T-resolved-now',
        rootBody: '**[Critical]** R1-3: fixed this pass',
      }),
      makeThread({
        threadId: 'T-already-resolved',
        isResolved: true,
        rootBody: '**[Critical]** R1-4: fixed earlier',
      }),
      makeThread({
        threadId: 'T-open-sugg-on',
        rootBody: '**[Suggestion]** R1-5: consider renaming',
      }),
      makeThread({
        threadId: 'T-open-sugg-off',
        rootBody: 'R1-6: consider renaming\n\n<!-- qwen-review suggestion -->',
      }),
      makeThread({
        threadId: 'T-foreign-crit',
        rootAuthor: 'human-reviewer',
        rootBody: '**[Critical]** please fix',
      }),
    ];

    const open = findOwnOpenCriticalThreads(
      threads,
      'Qwen-Code-Review-Bot',
      new Set(['T-resolved-now']),
    );
    expect(open.map((t) => t.threadId)).toEqual([
      'T-open-crit-on',
      'T-open-crit-off',
    ]);
  });

  it('returns empty when login is blank', () => {
    expect(
      findOwnOpenCriticalThreads([makeThread({ rootAuthor: '' })], ''),
    ).toEqual([]);
  });
});

describe('formatStaleDismissalMessage', () => {
  it('formats with and without round and truncates 40-char SHAs to 12 chars', () => {
    expect(
      formatStaleDismissalMessage(
        'e4e183a1960efa1e95c59e2852c138e78f4f323d',
        14,
      ),
    ).toBe(
      'Superseded by round 14 /review at e4e183a1960e: 0 blocking Critical findings remain.',
    );
    expect(formatStaleDismissalMessage('abc123')).toBe(
      'Superseded by /review at abc123: 0 blocking Critical findings remain.',
    );
  });
});

describe('fetchPullRequestReviews & dismissPullRequestReview', () => {
  it('paginates reviews, strips ANSI wrappers, and skips malformed entries', () => {
    ghMock.mockReturnValueOnce(
      `\x1b[32m${JSON.stringify([
        {
          id: 22,
          state: 'CHANGES_REQUESTED',
          body: ledgerBody(8),
          commit_id: 'b3cd8e6a',
          user: { login: 'qwen-code-review-bot' },
        },
        { id: 'bad', state: 'CHANGES_REQUESTED' },
        null,
      ])}\x1b[0m`,
    );

    const reviews = fetchPullRequestReviews('QwenLM/qwen-code', 19862);
    expect(ghMock).toHaveBeenCalledWith(
      'api',
      '--paginate',
      'repos/QwenLM/qwen-code/pulls/19862/reviews?per_page=100',
    );
    expect(reviews).toEqual([
      {
        id: 22,
        state: 'CHANGES_REQUESTED',
        author: 'qwen-code-review-bot',
        body: ledgerBody(8),
      },
    ]);
  });

  it('returns empty array on empty output and throws on GitHub error envelope', () => {
    ghMock.mockReturnValueOnce('');
    expect(fetchPullRequestReviews('QwenLM/qwen-code', 19862)).toEqual([]);

    ghMock.mockReturnValueOnce(JSON.stringify({ message: 'Not Found' }));
    expect(() => fetchPullRequestReviews('QwenLM/qwen-code', 19862)).toThrow(
      /returned an error payload: Not Found/,
    );
  });

  it('calls PUT .../dismissals with JSON message on stdin', () => {
    dismissPullRequestReview(
      'QwenLM/qwen-code',
      19862,
      22,
      'Superseded by round 14 /review at e4e183a1960e: 0 blocking Critical findings remain.',
    );
    expect(ghWithInputMock).toHaveBeenCalledWith(
      JSON.stringify({
        message:
          'Superseded by round 14 /review at e4e183a1960e: 0 blocking Critical findings remain.',
      }),
      'api',
      '-X',
      'PUT',
      'repos/QwenLM/qwen-code/pulls/19862/reviews/22/dismissals',
      '--input',
      '-',
    );
  });
});
