/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonGitHubPullRequest } from '@qwen-code/sdk/daemon';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import {
  computePrQuickFilterCounts,
  filterAndSortPullRequests,
  formatPrBranchDisplay,
  isLocalOnlySearchQuery,
  isPrActivelyWatched,
  isPrNeedsAttention,
  matchesPrLocalSearch,
  nextPrListLimit,
  sanitizeServerSearchQuery,
} from './github-prs-filter-model';

function makePr(
  overrides: Partial<DaemonGitHubPullRequest> = {},
): DaemonGitHubPullRequest {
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
    expect(isLocalOnlySearchQuery('fix login')).toBe(false);
    expect(isLocalOnlySearchQuery('   ')).toBe(false);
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

    const watchIndex = indexAutofixPrWatches(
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
    expect(counts).toEqual({ all: 3, attention: 2, draft: 1, watching: 0 });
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
  });
});
