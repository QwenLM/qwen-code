/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import {
  computePrQuickFilterCounts,
  enrichGitHubPullRequestsWithActivity,
  filterAndSortPullRequests,
  formatPrBranchDisplay,
  isLocalOnlySearchQuery,
  isPrActivelyWatched,
  isPrNeedsAttention,
  isPrReadyToMerge,
  matchesPrLocalSearch,
  nextPrListLimit,
  sanitizeServerSearchQuery,
  type FilterableGitHubPullRequest,
} from './github-prs-filter-model';

function makePr(
  overrides: Partial<FilterableGitHubPullRequest> = {},
): FilterableGitHubPullRequest {
  return {
    number: 100,
    title: 'Improve PR menu filtering',
    url: 'https://github.com/o/r/pull/100',
    author: 'alice',
    headRefName: 'feat/pr-filter',
    baseRefName: 'main',
    state: 'open',
    reviewDecision: 'approved',
    checks: 'passing',
    updatedAt: 1_700_000_000,
    ...overrides,
  };
}

function buildWatchIndex() {
  return indexAutofixPrWatches(
    new Map([
      [
        '',
        {
          available: true,
          watches: [
            {
              pr: 1,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/1',
              headRefName: 'feat/1',
              headSha: 'a'.repeat(40),
              pushes: 0,
              maxPushes: 10,
              session: 'sess-watch',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: true,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'task-1',
              },
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: null,
            },
          ],
        },
      ],
    ]),
    new Map([['', '/repo']]),
  );
}

describe('github-prs-filter-model', () => {
  it('steps limit from 30 -> 60 -> 100 -> null', () => {
    expect(nextPrListLimit(30)).toBe(60);
    expect(nextPrListLimit(60)).toBe(100);
    expect(nextPrListLimit(100)).toBeNull();
    expect(nextPrListLimit(10)).toBe(30);
  });

  it('matches local search tokens across #number, title, head/base branch, and author', () => {
    const pr = makePr({
      number: 412,
      title: 'Add Stacked PR target branch',
      headRefName: 'feat/stack-child',
      baseRefName: 'feat/stack-parent',
      author: 'octocat',
    });
    expect(matchesPrLocalSearch(pr, '')).toBe(true);
    expect(matchesPrLocalSearch(pr, '#412')).toBe(true);
    expect(matchesPrLocalSearch(pr, '412 octocat')).toBe(true);
    expect(matchesPrLocalSearch(pr, 'stack-parent')).toBe(true);
    expect(matchesPrLocalSearch(pr, 'stacked child')).toBe(true);
    expect(matchesPrLocalSearch(pr, '#412 missing-token')).toBe(false);
  });

  it('sanitizes server search queries and flags local-only inputs', () => {
    expect(sanitizeServerSearchQuery('  fix login  ')).toBe('fix login');
    expect(sanitizeServerSearchQuery('')).toBeUndefined();
    expect(sanitizeServerSearchQuery('   ')).toBeUndefined();
    expect(sanitizeServerSearchQuery('-exclude')).toBeUndefined();
    expect(sanitizeServerSearchQuery('foo\u0000bar')).toBeUndefined();
    expect(sanitizeServerSearchQuery('a'.repeat(257))).toBeUndefined();

    expect(isLocalOnlySearchQuery('-exclude')).toBe(true);
    expect(isLocalOnlySearchQuery('  -exclude')).toBe(true);
    expect(isLocalOnlySearchQuery('fix login')).toBe(false);
    expect(isLocalOnlySearchQuery('   ')).toBe(false);
    expect(isLocalOnlySearchQuery('a'.repeat(257))).toBe(false);
    expect(isLocalOnlySearchQuery('foo\u0000bar')).toBe(false);
  });

  it('identifies attention-needed PRs and active watches', () => {
    const failing = makePr({ number: 1, checks: 'failing' });
    const changes = makePr({
      number: 2,
      checks: 'passing',
      reviewDecision: 'changes_requested',
    });
    const clean = makePr({
      number: 3,
      checks: 'passing',
      reviewDecision: 'approved',
    });
    expect(isPrNeedsAttention(failing)).toBe(true);
    expect(isPrNeedsAttention(changes)).toBe(true);
    expect(isPrNeedsAttention(clean)).toBe(false);

    const watchIndex = buildWatchIndex();
    expect(
      isPrActivelyWatched(
        makePr({ number: 1, url: 'https://github.com/o/r/pull/1' }),
        watchIndex,
      ),
    ).toBe(true);
    expect(
      isPrActivelyWatched(
        makePr({ number: 2, url: 'https://github.com/o/r/pull/2' }),
        watchIndex,
      ),
    ).toBe(false);
  });

  it('applies attention and watching quick filters and includes watchIndex in counts', () => {
    const watchIndex = buildWatchIndex();
    const failing = makePr({
      number: 1,
      url: 'https://github.com/o/r/pull/1',
      checks: 'failing',
      reviewDecision: 'approved',
    });
    const changes = makePr({
      number: 2,
      url: 'https://github.com/o/r/pull/2',
      checks: 'passing',
      reviewDecision: 'changes_requested',
    });
    const clean = makePr({
      number: 3,
      url: 'https://github.com/o/r/pull/3',
      checks: 'passing',
      reviewDecision: 'approved',
    });
    const input = [failing, changes, clean];

    const attention = filterAndSortPullRequests(input, {
      search: '',
      quickFilter: 'attention',
      sortOrder: 'updated',
    });
    expect(attention.map((p) => p.number).sort((a, b) => a - b)).toEqual([
      1, 2,
    ]);

    const watching = filterAndSortPullRequests(input, {
      search: '',
      quickFilter: 'watching',
      sortOrder: 'updated',
      watchIndex,
    });
    expect(watching.map((p) => p.number)).toEqual([1]);

    expect(computePrQuickFilterCounts(input, watchIndex)).toEqual({
      all: 3,
      attention: 2,
      readyToMerge: 1,
      draft: 0,
      watching: 1,
    });
  });

  it('recognizes conflicts, unresolved review threads, and failing verification in isPrNeedsAttention and supports ready_to_merge quick filter', () => {
    const ready = makePr({
      number: 201,
      state: 'open',
      reviewDecision: 'approved',
      checks: 'passing',
      mergeable: 'mergeable',
      verification: { status: 'passed' },
    });
    const conflicting = makePr({
      number: 202,
      state: 'open',
      reviewDecision: 'approved',
      checks: 'passing',
      mergeable: 'conflicting',
    });
    const unresolved = makePr({
      number: 203,
      state: 'open',
      reviewDecision: 'approved',
      checks: 'passing',
      unresolvedReviewThreads: 2,
    });
    const verifyFailed = makePr({
      number: 204,
      state: 'open',
      reviewDecision: 'approved',
      checks: 'passing',
      verification: { status: 'failed' },
    });
    const draftFlag = makePr({
      number: 205,
      state: 'open',
      isDraft: true,
      reviewDecision: 'approved',
      checks: 'passing',
    });
    const merged = makePr({
      number: 206,
      state: 'merged',
      reviewDecision: 'approved',
      checks: 'passing',
    });

    expect(isPrNeedsAttention(ready)).toBe(false);
    expect(isPrNeedsAttention(conflicting)).toBe(true);
    expect(isPrNeedsAttention(unresolved)).toBe(true);
    expect(isPrNeedsAttention(verifyFailed)).toBe(true);

    expect(isPrReadyToMerge(ready)).toBe(true);
    expect(isPrReadyToMerge(conflicting)).toBe(false);
    expect(isPrReadyToMerge(unresolved)).toBe(false);
    expect(isPrReadyToMerge(verifyFailed)).toBe(false);
    expect(isPrReadyToMerge(draftFlag)).toBe(false);
    expect(isPrReadyToMerge(merged)).toBe(false);

    const all = [
      ready,
      conflicting,
      unresolved,
      verifyFailed,
      draftFlag,
      merged,
    ];
    expect(
      filterAndSortPullRequests(all, {
        search: '',
        quickFilter: 'ready_to_merge',
        sortOrder: 'updated',
      }).map((p) => p.number),
    ).toEqual([201]);
    expect(
      filterAndSortPullRequests(all, {
        search: '',
        quickFilter: 'attention',
        sortOrder: 'attentionFirst',
      })
        .map((p) => p.number)
        .sort((a, b) => a - b),
    ).toEqual([202, 203, 204]);
  });

  it('enriches PR list items with live session activity while blocking stale-head verification carryover', () => {
    const HEAD_A = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
    const HEAD_B = 'f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5';
    const prs = [
      makePr({
        number: 301,
        url: 'https://github.com/o/r/pull/301',
        headSha: HEAD_A,
        mergeable: 'mergeable',
      }),
      makePr({
        number: 302,
        url: 'https://github.com/o/r/pull/302',
        headSha: HEAD_B,
        mergeable: 'mergeable',
      }),
      makePr({
        number: 303,
        url: 'https://github.com/o/r/pull/303',
        headSha: HEAD_A,
        mergeable: 'unknown',
      }),
    ];
    const activityByPrUrl = new Map([
      [
        'https://github.com/o/r/pull/301',
        {
          observedAt: '2026-12-19T00:01:00Z',
          headSha: HEAD_A,
          unresolvedReviewThreads: 1,
          verification: {
            status: 'failed' as const,
            headSha: HEAD_A.slice(0, 7).toUpperCase(),
            updatedAt: '2026-12-19T00:01:00Z',
          },
        },
      ],
      [
        'https://github.com/o/r/pull/302',
        {
          observedAt: '2026-12-19T00:01:00Z',
          headSha: HEAD_A,
          unresolvedReviewThreads: 3,
          verification: {
            status: 'failed' as const,
            headSha: HEAD_A,
            updatedAt: '2026-12-19T00:01:00Z',
          },
        },
      ],
      [
        'https://github.com/o/r/pull/303',
        {
          observedAt: '2026-12-19T00:01:00Z',
          headSha: HEAD_A,
          mergeable: 'conflicting' as const,
          verification: {
            status: 'running' as const,
            headSha: HEAD_A,
            updatedAt: '2026-12-19T00:01:00Z',
          },
        },
      ],
    ]);

    const enriched = enrichGitHubPullRequestsWithActivity(prs, activityByPrUrl);
    // PR #301: matching head verification failure + unresolved threads -> attention, not ready.
    expect(isPrNeedsAttention(enriched[0]!)).toBe(true);
    expect(isPrReadyToMerge(enriched[0]!)).toBe(false);

    // PR #302: stale-head activity pointing at HEAD_A does not poison HEAD_B.
    expect(isPrNeedsAttention(enriched[1]!)).toBe(false);
    expect(isPrReadyToMerge(enriched[1]!)).toBe(true);

    // PR #303: fallback mergeable='conflicting' from matching-head activity + running verification.
    expect(enriched[2]?.mergeable).toBe('conflicting');
    expect(isPrNeedsAttention(enriched[2]!)).toBe(true);
    expect(isPrReadyToMerge(enriched[2]!)).toBe(false);

    // Verification missing headSha on a PR with a known headSha is ignored fail-closed.
    const missingVerifyHead = makePr({
      number: 304,
      headSha: HEAD_A,
      mergeable: 'mergeable',
      verification: { status: 'failed' },
    });
    expect(isPrNeedsAttention(missingVerifyHead)).toBe(false);
    expect(isPrReadyToMerge(missingVerifyHead)).toBe(true);

    // attentionFirst ranks verification-failed + review issues above single severe, review-only, and clean PRs.
    const cleanLatest = makePr({
      number: 401,
      updatedAt: 900,
      checks: 'passing',
      reviewDecision: 'approved',
    });
    const reviewOnly = makePr({
      number: 402,
      updatedAt: 800,
      checks: 'passing',
      unresolvedReviewThreads: 1,
    });
    const verifyOnly = makePr({
      number: 403,
      updatedAt: 700,
      headSha: HEAD_A,
      checks: 'passing',
      verification: { status: 'failed', headSha: HEAD_A },
    });
    const verifyAndReview = makePr({
      number: 404,
      updatedAt: 600,
      headSha: HEAD_A,
      checks: 'passing',
      unresolvedReviewThreads: 2,
      verification: { status: 'failed', headSha: HEAD_A },
    });
    expect(
      filterAndSortPullRequests(
        [cleanLatest, reviewOnly, verifyOnly, verifyAndReview],
        { search: '', quickFilter: 'all', sortOrder: 'attentionFirst' },
      ).map((p) => p.number),
    ).toEqual([404, 403, 402, 401]);
  });

  it('breaks attentionFirst ties by PR number descending while updated stays pure updatedAt order', () => {
    const makeTie = (number: number) =>
      makePr({
        number,
        checks: 'passing',
        reviewDecision: 'approved',
        updatedAt: 500,
      });
    const ascending = [makeTie(11), makeTie(12)];
    const descending = [makeTie(12), makeTie(11)];

    expect(
      filterAndSortPullRequests(ascending, {
        search: '',
        quickFilter: 'all',
        sortOrder: 'attentionFirst',
      }).map((p) => p.number),
    ).toEqual([12, 11]);
    expect(
      filterAndSortPullRequests(descending, {
        search: '',
        quickFilter: 'all',
        sortOrder: 'attentionFirst',
      }).map((p) => p.number),
    ).toEqual([12, 11]);

    expect(
      filterAndSortPullRequests(ascending, {
        search: '',
        quickFilter: 'all',
        sortOrder: 'updated',
      }).map((p) => p.number),
    ).toEqual([11, 12]);
    expect(
      filterAndSortPullRequests(descending, {
        search: '',
        quickFilter: 'all',
        sortOrder: 'updated',
      }).map((p) => p.number),
    ).toEqual([12, 11]);
  });

  it('filters by quickFilter and sorts by attentionFirst or updated without mutating input', () => {
    const oldestFailing = makePr({
      number: 10,
      checks: 'failing',
      reviewDecision: 'approved',
      updatedAt: 100,
    });
    const middleChanges = makePr({
      number: 11,
      checks: 'passing',
      reviewDecision: 'changes_requested',
      updatedAt: 200,
    });
    const newestDraft = makePr({
      number: 12,
      state: 'draft',
      checks: 'passing',
      reviewDecision: null,
      updatedAt: 300,
    });
    const input = [oldestFailing, middleChanges, newestDraft];

    const byUpdated = filterAndSortPullRequests(input, {
      search: '',
      quickFilter: 'all',
      sortOrder: 'updated',
    });
    expect(byUpdated.map((p) => p.number)).toEqual([12, 11, 10]);

    const byAttention = filterAndSortPullRequests(input, {
      search: '',
      quickFilter: 'all',
      sortOrder: 'attentionFirst',
    });
    expect(byAttention.map((p) => p.number)).toEqual([10, 11, 12]);
    // Input order untouched
    expect(input.map((p) => p.number)).toEqual([10, 11, 12]);

    const draftOnly = filterAndSortPullRequests(input, {
      search: '',
      quickFilter: 'draft',
      sortOrder: 'updated',
    });
    expect(draftOnly.map((p) => p.number)).toEqual([12]);

    const counts = computePrQuickFilterCounts(input);
    expect(counts).toEqual({
      all: 3,
      attention: 2,
      readyToMerge: 0,
      draft: 1,
      watching: 0,
    });
  });

  it('formats stacked PR target branches when baseRefName is non-default', () => {
    expect(
      formatPrBranchDisplay({
        headRefName: 'feat/part-2',
        baseRefName: 'feat/part-1',
      }),
    ).toEqual({
      text: 'feat/part-2 → feat/part-1',
      isStacked: true,
      baseRefName: 'feat/part-1',
    });

    expect(
      formatPrBranchDisplay({
        headRefName: 'feat/part-1',
        baseRefName: 'main',
      }),
    ).toEqual({
      text: 'feat/part-1',
      isStacked: false,
    });

    expect(
      formatPrBranchDisplay({
        headRefName: 'feat/part-1',
        baseRefName: 'master',
      }),
    ).toEqual({
      text: 'feat/part-1',
      isStacked: false,
    });

    expect(
      formatPrBranchDisplay({
        headRefName: 'feat/part-1',
        baseRefName: 'develop',
      }),
    ).toEqual({
      text: 'feat/part-1 → develop',
      isStacked: true,
      baseRefName: 'develop',
    });
  });

  it('drops stale server verification fields and compares server vs activity verification freshness', () => {
    const HEAD_A = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
    const staleVerification = {
      status: 'failed' as const,
      headSha: 'bbbbbbb',
      updatedAt: '2026-12-19T00:00:00Z',
    };
    const stalePr = makePr({
      number: 410,
      url: 'https://github.com/o/r/pull/410',
      headSha: HEAD_A,
      verification: staleVerification,
    });
    const serverThreadsPr = makePr({
      number: 413,
      url: 'https://github.com/o/r/pull/413',
      headSha: HEAD_A,
      unresolvedReviewThreads: 4,
    });
    const activityByUrl = new Map([
      [
        'https://github.com/o/r/pull/410',
        {
          observedAt: '2026-12-19T00:05:00Z',
          headSha: HEAD_A,
          checks: 'passing' as const,
          mergeable: 'mergeable' as const,
        },
      ],
    ]);

    // Activity matches current head but has no verification: stale server verification must not survive.
    const enriched = enrichGitHubPullRequestsWithActivity(
      [stalePr],
      activityByUrl,
    );
    expect(enriched[0]?.verification).toBeUndefined();
    expect(isPrNeedsAttention(enriched[0]!)).toBe(false);
    expect(isPrReadyToMerge(enriched[0]!)).toBe(true);
    // Server-provided unresolved review threads survive when activity has none.
    const [threadsEnriched] = enrichGitHubPullRequestsWithActivity(
      [serverThreadsPr],
      new Map([
        [
          'https://github.com/o/r/pull/413',
          {
            observedAt: '2026-12-19T00:05:00Z',
            headSha: HEAD_A,
            checks: 'passing' as const,
          },
        ],
      ]),
    );
    expect(threadsEnriched?.unresolvedReviewThreads).toBe(4);

    // Without a matching activity entry, stale server verification is still stripped.
    const [enrichedWithoutActivity] = enrichGitHubPullRequestsWithActivity(
      [stalePr],
      new Map([
        [
          'https://github.com/o/r/pull/999',
          {
            observedAt: '2026-12-19T00:05:00Z',
            headSha: HEAD_A,
            checks: 'passing' as const,
          },
        ],
      ]),
    );
    expect(enrichedWithoutActivity?.verification).toBeUndefined();

    // Even with no activity map at all, stale server verification is stripped.
    const [emptyMapEnriched] = enrichGitHubPullRequestsWithActivity(
      [stalePr],
      undefined,
    );
    expect(emptyMapEnriched?.verification).toBeUndefined();

    // Newer server verification beats older activity verification.
    const serverNewer = makePr({
      number: 411,
      url: 'https://github.com/o/r/pull/411',
      headSha: HEAD_A,
      verification: {
        status: 'failed' as const,
        headSha: HEAD_A.slice(0, 7),
        updatedAt: '2026-12-19T02:00:00Z',
      },
    });
    const activityOlder = new Map([
      [
        'https://github.com/o/r/pull/411',
        {
          observedAt: '2026-12-19T01:00:00Z',
          headSha: HEAD_A,
          verification: {
            status: 'passed' as const,
            headSha: HEAD_A,
            updatedAt: '2026-12-19T01:00:00Z',
          },
        },
      ],
    ]);
    const [serverWins] = enrichGitHubPullRequestsWithActivity(
      [serverNewer],
      activityOlder,
    );
    expect(serverWins?.verification?.status).toBe('failed');

    // Newer activity verification beats older server verification.
    const serverOlder = makePr({
      number: 412,
      url: 'https://github.com/o/r/pull/412',
      headSha: HEAD_A,
      verification: {
        status: 'failed' as const,
        headSha: HEAD_A,
        updatedAt: '2026-12-19T00:30:00Z',
      },
    });
    const activityNewer = new Map([
      [
        'https://github.com/o/r/pull/412',
        {
          observedAt: '2026-12-19T01:00:00Z',
          headSha: HEAD_A,
          verification: {
            status: 'passed' as const,
            headSha: HEAD_A,
            updatedAt: '2026-12-19T01:00:00Z',
          },
        },
      ],
    ]);
    const [activityWins] = enrichGitHubPullRequestsWithActivity(
      [serverOlder],
      activityNewer,
    );
    expect(activityWins?.verification?.status).toBe('passed');

    // A stale session-cache count of 0 must not override the refreshed list's explicit 2.
    const refreshedThreadsPr = makePr({
      number: 414,
      url: 'https://github.com/o/r/pull/414',
      headSha: HEAD_A,
      unresolvedReviewThreads: 2,
    });
    const staleSessionActivity = new Map([
      [
        'https://github.com/o/r/pull/414',
        {
          observedAt: '2026-12-19T00:01:00Z',
          headSha: HEAD_A,
          unresolvedReviewThreads: 0,
        },
      ],
    ]);
    const [refreshedWin] = enrichGitHubPullRequestsWithActivity(
      [refreshedThreadsPr],
      staleSessionActivity,
    );
    expect(refreshedWin?.unresolvedReviewThreads).toBe(2);
    expect(isPrNeedsAttention(refreshedWin!)).toBe(true);
  });
});
