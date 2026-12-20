/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionPrActivity,
  DaemonSessionPrVerification,
} from '@qwen-code/sdk/daemon';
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
      mergeable: 'mergeable',
      verification: { status: 'passed' },
    });
    const conflicting = makePr({ number: 202, mergeable: 'conflicting' });
    const unresolved = makePr({ number: 203, unresolvedReviewThreads: 2 });
    const verifyFailed = makePr({
      number: 204,
      verification: { status: 'failed' },
    });
    const draftFlag = makePr({ number: 205, isDraft: true });
    const merged = makePr({ number: 206, state: 'merged' });
    const all = [
      ready,
      conflicting,
      unresolved,
      verifyFailed,
      draftFlag,
      merged,
    ];

    expect(
      [ready, conflicting, unresolved, verifyFailed].map(isPrNeedsAttention),
    ).toEqual([false, true, true, true]);
    expect(all.map(isPrReadyToMerge)).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
    ]);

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
    const OBS = '2026-12-19T00:01:00Z';
    const url = (n: number) => `https://github.com/o/r/pull/${n}`;
    const verification = (
      status: DaemonSessionPrVerification['status'],
      headSha = HEAD_A,
    ): DaemonSessionPrVerification => ({ status, headSha, updatedAt: OBS });
    const prAt = (
      number: number,
      overrides: Partial<ReturnType<typeof makePr>> = {},
    ) =>
      makePr({
        number,
        url: url(number),
        headSha: HEAD_A,
        mergeable: 'mergeable',
        ...overrides,
      });
    const activity = (
      number: number,
      overrides: Partial<DaemonSessionPrActivity> = {},
    ): [string, DaemonSessionPrActivity] => [
      url(number),
      { observedAt: OBS, headSha: HEAD_A, ...overrides },
    ];
    const enriched = enrichGitHubPullRequestsWithActivity(
      [
        prAt(301),
        prAt(302, { headSha: HEAD_B }),
        prAt(303, { mergeable: 'unknown' }),
      ],
      new Map([
        activity(301, {
          unresolvedReviewThreads: 1,
          verification: verification(
            'failed',
            HEAD_A.slice(0, 7).toUpperCase(),
          ),
        }),
        activity(302, {
          unresolvedReviewThreads: 3,
          verification: verification('failed'),
        }),
        activity(303, {
          mergeable: 'conflicting',
          verification: verification('running'),
        }),
      ]),
    );
    // PR #301: matching head verification failure + unresolved threads -> attention, not ready.
    expect(enriched[0]).toMatchObject({
      headSha: HEAD_A,
      unresolvedReviewThreads: 1,
      verification: { status: 'failed' },
    });
    expect(isPrNeedsAttention(enriched[0]!)).toBe(true);
    expect(isPrReadyToMerge(enriched[0]!)).toBe(false);
    // PR #302: stale-head activity pointing at HEAD_A does not poison HEAD_B.
    expect(enriched[1]?.verification).toBeUndefined();
    expect(enriched[1]?.unresolvedReviewThreads).toBeUndefined();
    expect(isPrNeedsAttention(enriched[1]!)).toBe(false);
    expect(isPrReadyToMerge(enriched[1]!)).toBe(true);
    // PR #303: fallback mergeable='conflicting' from matching-head activity + running verification.
    expect(enriched[2]).toMatchObject({ mergeable: 'conflicting' });
    expect(isPrNeedsAttention(enriched[2]!)).toBe(true);
    expect(isPrReadyToMerge(enriched[2]!)).toBe(false);
    // Verification missing headSha on a PR with a known headSha is ignored fail-closed.
    const missingVerifyHead = prAt(304, {
      verification: { status: 'failed' },
    });
    expect(isPrNeedsAttention(missingVerifyHead)).toBe(false);
    expect(isPrReadyToMerge(missingVerifyHead)).toBe(true);
    // attentionFirst ranks verification-failed + review issues above single severe, review-only, and clean PRs.
    const failedAt = (
      number: number,
      updatedAt: number,
      extra: Partial<ReturnType<typeof makePr>> = {},
    ) =>
      prAt(number, {
        updatedAt,
        verification: { status: 'failed', headSha: HEAD_A },
        ...extra,
      });
    const ranked = [
      prAt(401, { updatedAt: 900 }),
      prAt(402, { updatedAt: 800, unresolvedReviewThreads: 1 }),
      failedAt(403, 700),
      failedAt(404, 600, { unresolvedReviewThreads: 2 }),
    ];
    expect(
      filterAndSortPullRequests(ranked, {
        search: '',
        quickFilter: 'all',
        sortOrder: 'attentionFirst',
      }).map((p) => p.number),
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
    const URL = (n: number) => `https://github.com/o/r/pull/${n}`;
    const OBS = '2026-12-19T00:05:00Z';
    const T0 = '2026-12-19T00:00:00Z';
    const T1 = '2026-12-19T01:00:00Z';
    const T2 = '2026-12-19T02:00:00Z';
    const verify = (
      status: DaemonSessionPrVerification['status'],
      updatedAt: string,
      headSha = HEAD_A,
    ): DaemonSessionPrVerification => ({ status, headSha, updatedAt });
    const prAt = (
      number: number,
      overrides: Partial<ReturnType<typeof makePr>> = {},
    ) => makePr({ number, url: URL(number), headSha: HEAD_A, ...overrides });
    const enrichOne = (
      pr: ReturnType<typeof makePr>,
      activity?: DaemonSessionPrActivity,
    ) =>
      enrichGitHubPullRequestsWithActivity(
        [pr],
        activity ? new Map([[pr.url, activity]]) : undefined,
      )[0]!;
    const stalePr = prAt(410, {
      verification: verify('failed', T0, 'bbbbbbb'),
    });
    // Activity matches current head but has no verification: stale server verification must not survive.
    const enriched = enrichOne(stalePr, {
      observedAt: OBS,
      headSha: HEAD_A,
      checks: 'passing',
      mergeable: 'mergeable',
    });
    expect(enriched.verification).toBeUndefined();
    expect(isPrNeedsAttention(enriched)).toBe(false);
    expect(isPrReadyToMerge(enriched)).toBe(true);
    // Server-provided unresolved review threads survive when activity has none.
    expect(
      enrichOne(prAt(413, { unresolvedReviewThreads: 4 }), {
        observedAt: OBS,
        headSha: HEAD_A,
        checks: 'passing',
      }).unresolvedReviewThreads,
    ).toBe(4);
    // Without a matching activity entry, stale server verification is still stripped.
    const [unmatched] = enrichGitHubPullRequestsWithActivity(
      [stalePr],
      new Map([[URL(999), { observedAt: OBS, headSha: HEAD_A }]]),
    );
    expect(unmatched?.verification).toBeUndefined();
    // Even with no activity map at all, stale server verification is stripped.
    expect(enrichOne(stalePr).verification).toBeUndefined();
    // Newer server verification beats older activity verification.
    const serverWins = enrichOne(
      prAt(411, {
        verification: verify('failed', T2, HEAD_A.slice(0, 7)),
      }),
      {
        observedAt: T1,
        headSha: HEAD_A,
        verification: verify('passed', T1),
      },
    );
    expect(serverWins.verification?.status).toBe('failed');
    // Newer activity verification beats older server verification.
    const activityWins = enrichOne(
      prAt(412, {
        verification: verify('failed', '2026-12-19T00:30:00Z'),
      }),
      {
        observedAt: T1,
        headSha: HEAD_A,
        verification: verify('passed', T1),
      },
    );
    expect(activityWins.verification?.status).toBe('passed');
    // A stale session-cache count of 0 must not override the refreshed list's explicit 2.
    const refreshedWin = enrichOne(prAt(414, { unresolvedReviewThreads: 2 }), {
      observedAt: '2026-12-19T00:01:00Z',
      headSha: HEAD_A,
      unresolvedReviewThreads: 0,
    });
    expect(refreshedWin.unresolvedReviewThreads).toBe(2);
    expect(isPrNeedsAttention(refreshedWin)).toBe(true);
  });
});
