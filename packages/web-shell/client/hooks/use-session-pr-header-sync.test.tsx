/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { describe, expect, it } from 'vitest';
import { mergeSessionSummary } from './use-session-pr-header-sync';

function makeSummary(
  sessionId: string,
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd: '/repo/demo',
    displayName: `Session ${sessionId}`,
    updatedAt: '2026-12-10T06:00:00.000Z',
    clientCount: 1,
    ...overrides,
  };
}

describe('mergeSessionSummary', () => {
  it('distinguishes catalog unbind (empty array) from unreadable omission (undefined) and preserves catalog-only worktree fallbacks', () => {
    const prev = makeSummary('s1', {
      displayName: 'Catalog title',
      worktree: { slug: 'wt', path: '/repo/.wt', branch: 'feat/x' },
      branch: { name: 'feat/x', baseBranch: 'main' },
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'open',
        },
      ],
    });

    // Omitting `prs` on a catalog row means the sidecar was unreadable
    // (unknown bindings), so previously known bindings must be preserved.
    const omittedOnUnreadable = makeSummary('s1', {
      displayName: undefined,
      worktree: undefined,
      branch: undefined,
      prs: undefined,
      prsUnreadable: true,
    });
    const kept = mergeSessionSummary(prev, omittedOnUnreadable, 'catalog');
    expect(kept.prs).toEqual(prev.prs);
    expect(kept.prsUnreadable).toBe(true);
    expect(kept.displayName).toBe('Catalog title');
    expect(kept.worktree).toEqual(prev.worktree);
    expect(kept.branch).toEqual(prev.branch);

    // When `prev` already carries `prsUnreadable: true` and a later catalog row
    // omits both `prs` and `prsUnreadable`, the fallback keeps the warning set.
    const keptFallback = mergeSessionSummary(
      kept,
      makeSummary('s1', { prs: undefined, prsUnreadable: undefined }),
      'catalog',
    );
    expect(keptFallback.prs).toEqual(prev.prs);
    expect(keptFallback.prsUnreadable).toBe(true);

    // An explicit empty array is an authoritative unbind and clears prsUnreadable.
    const explicitUnbind = makeSummary('s1', {
      displayName: undefined,
      worktree: undefined,
      branch: undefined,
      prs: [],
      prsUnreadable: undefined,
    });
    const unbound = mergeSessionSummary(kept, explicitUnbind, 'catalog');
    expect(unbound.prs).toEqual([]);
    expect(unbound.prsUnreadable).toBeUndefined();
    expect(unbound.worktree).toEqual(prev.worktree);
    expect(unbound.branch).toEqual(prev.branch);

    // Status merges trust the server's cleared worktree/branch (e.g. after handoff local).
    const statusClearedWorktree = makeSummary('s1', {
      worktree: undefined,
      branch: undefined,
      prs: prev.prs,
    });
    const cleared = mergeSessionSummary(prev, statusClearedWorktree, 'status');
    expect(cleared.worktree).toBeUndefined();
    expect(cleared.branch).toBeUndefined();
  });

  it('applies explicit dependency clears from /status and drops non-delivery edges', () => {
    const upstream = { number: 3, url: 'https://github.com/a/b/pull/3' };
    const base = {
      number: 42,
      url: 'https://github.com/example/repo/pull/42',
      source: 'create' as const,
    };
    const prev = makeSummary('s1', {
      prs: [{ ...base, dependsOnPrs: [upstream] }],
    });
    const cleared = mergeSessionSummary(
      prev,
      makeSummary('s1', { prs: [base] }),
      'status',
    );
    expect(cleared.prs?.[0]).not.toHaveProperty('dependsOnPrs');

    const review = mergeSessionSummary(
      prev,
      makeSummary('s1', {
        prs: [{ ...base, role: 'review', dependsOnPrs: [upstream] }],
      }),
      'status',
    );
    expect(review.prs?.[0]).not.toHaveProperty('dependsOnPrs');

    const observedPrev = makeSummary('s1', {
      prs: [
        {
          ...base,
          dependsOnPrs: [upstream],
          activity: { observedAt: '2026-12-12T06:00:00.000Z' },
        },
      ],
    });
    expect(
      mergeSessionSummary(
        observedPrev,
        makeSummary('s1', { prs: [base] }),
        'status',
      ).prs?.[0]?.dependsOnPrs,
    ).toEqual([upstream]);
    expect(
      mergeSessionSummary(
        observedPrev,
        makeSummary('s1', {
          prs: [
            {
              ...base,
              activity: { observedAt: '2026-12-11T06:00:00.000Z' },
            },
          ],
        }),
        'status',
      ).prs?.[0]?.dependsOnPrs,
    ).toEqual([upstream]);
    expect(
      mergeSessionSummary(
        observedPrev,
        makeSummary('s1', {
          prs: [
            {
              ...base,
              activity: { observedAt: '2026-12-13T06:00:00.000Z' },
            },
          ],
        }),
        'status',
      ).prs?.[0],
    ).not.toHaveProperty('dependsOnPrs');
  });

  it('orders dependency state by its update marker and adopts fresh role clears', () => {
    const upstream = { number: 3, url: 'https://github.com/a/b/pull/3' };
    const base = {
      number: 42,
      url: 'https://github.com/example/repo/pull/42',
      source: 'create' as const,
    };
    const t1 = '2026-12-12T06:00:00.000Z';
    const t2 = '2026-12-12T07:00:00.000Z';
    const t3 = '2026-12-12T08:00:00.000Z';
    const withEdge = (updatedAt: string) => ({
      ...base,
      dependsOnPrs: [upstream],
      dependsOnPrsUpdatedAt: updatedAt,
    });
    const edge = makeSummary('s1', { prs: [withEdge(t2)] });
    const staleNoEdge = makeSummary('s1', {
      prs: [{ ...base, dependsOnPrsUpdatedAt: t1 }],
    });
    expect(
      mergeSessionSummary(edge, staleNoEdge, 'status').prs?.[0],
    ).toMatchObject({ dependsOnPrs: [upstream], dependsOnPrsUpdatedAt: t2 });

    const equalEdge = makeSummary('s1', { prs: [withEdge(t2)] });
    const equalClear = makeSummary('s1', {
      prs: [{ ...base, dependsOnPrsUpdatedAt: t2 }],
    });
    expect(
      mergeSessionSummary(equalEdge, equalClear, 'status').prs?.[0],
    ).toMatchObject({ dependsOnPrs: [upstream], dependsOnPrsUpdatedAt: t2 });
    expect(
      mergeSessionSummary(equalClear, equalEdge, 'status').prs?.[0],
    ).toMatchObject({ dependsOnPrs: [upstream], dependsOnPrsUpdatedAt: t2 });

    const cleared = makeSummary('s1', {
      prs: [{ ...base, dependsOnPrsUpdatedAt: t2 }],
    });
    const staleEdge = makeSummary('s1', {
      prs: [withEdge(t1)],
    });
    expect(
      mergeSessionSummary(cleared, staleEdge, 'status').prs?.[0],
    ).not.toHaveProperty('dependsOnPrs');

    const freshClear = makeSummary('s1', {
      prs: [{ ...base, dependsOnPrsUpdatedAt: t3 }],
    });
    expect(
      mergeSessionSummary(edge, freshClear, 'status').prs?.[0],
    ).not.toHaveProperty('dependsOnPrs');

    const staleReview = makeSummary('s1', {
      prs: [
        {
          ...base,
          role: 'review',
          activity: { observedAt: t1 },
        },
      ],
    });
    const freshClearedRole = makeSummary('s1', {
      prs: [
        {
          ...base,
          dependsOnPrs: [upstream],
          dependsOnPrsUpdatedAt: t2,
          activity: { observedAt: t2 },
        },
      ],
    });
    const merged = mergeSessionSummary(staleReview, freshClearedRole, 'status')
      .prs?.[0];
    expect(merged?.role).toBeUndefined();
    expect(merged?.dependsOnPrs).toEqual([upstream]);

    const clearVariant = makeSummary('s1', {
      prs: [
        {
          ...base,
          url: `${base.url}/files`,
          dependsOnPrsUpdatedAt: t3,
          activity: { observedAt: t3 },
        },
      ],
    });
    const variantMerged = mergeSessionSummary(edge, clearVariant, 'status')
      .prs?.[0];
    expect(variantMerged).not.toHaveProperty('dependsOnPrs');
    expect(variantMerged?.dependsOnPrsUpdatedAt).toBe(t3);

    const edgeVariant = makeSummary('s1', {
      prs: [
        {
          ...base,
          url: `${base.url}/files`,
          dependsOnPrs: [upstream],
          dependsOnPrsUpdatedAt: t3,
        },
      ],
    });
    const keptEdge = mergeSessionSummary(edge, edgeVariant, 'status').prs?.[0];
    expect(keptEdge).toMatchObject({
      url: base.url,
      dependsOnPrs: [upstream],
      dependsOnPrsUpdatedAt: t3,
    });

    const attestedUrl = 'https://github.com/QwenLM/qwen-code/pull/42';
    const attestedEdge = makeSummary('s1', {
      prs: [
        {
          ...base,
          url: attestedUrl,
          dependsOnPrs: [upstream],
          dependsOnPrsUpdatedAt: t2,
        },
      ],
    });
    const attestedVariant = makeSummary('s1', {
      prs: [
        {
          ...base,
          url: `${attestedUrl}/files`,
          dependsOnPrs: [upstream],
          dependsOnPrsUpdatedAt: t3,
        },
      ],
    });
    expect(
      mergeSessionSummary(attestedEdge, attestedVariant, 'status').prs?.[0]
        ?.url,
    ).toBe(attestedUrl);
  });

  it('preserves a role when neither side carries a newer status observation', () => {
    const pr = {
      number: 42,
      url: 'https://github.com/example/repo/pull/42',
      source: 'create' as const,
    };
    const prev = makeSummary('s1', { prs: [{ ...pr, role: 'review' }] });
    const next = makeSummary('s1', { prs: [{ ...pr }] });
    expect(mergeSessionSummary(prev, next, 'status').prs?.[0]?.role).toBe(
      'review',
    );
  });

  it('prevents frozen bind-time /status snapshots from regressing merged/activity/source, handles comment skew, and matches daemon number identity and 10-PR cap', () => {
    const newerCatalogSummary = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/QwenLM/qwen-code/pull/42/',
          state: 'merged',
          source: 'create',
          activity: {
            observedAt: '2026-12-10T06:30:00.000Z',
            commentsObservedAt: '2026-12-10T06:20:00.000Z',
            headSha: 'b'.repeat(40),
            checks: 'passing',
          },
        },
        {
          number: 43,
          url: 'https://github.com/QwenLM/qwen-code/pull/43',
          state: 'open',
          activity: {
            observedAt: '2026-12-10T06:35:00.000Z',
            headSha: 'c'.repeat(40),
            checks: 'pending',
          },
        },
      ],
    });
    const frozenStatusSummary = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/qwenlm/qwen-code/pull/42',
          state: 'open',
          source: 'review',
          activity: {
            observedAt: '2026-12-10T06:00:00.000Z',
            commentsObservedAt: '2026-12-10T06:40:00.000Z',
            headSha: 'a'.repeat(40),
            checks: 'failing',
            failingChecks: ['CI / old'],
            latestComment: {
              id: 'c-new',
              createdAt: '2026-12-10T06:39:00.000Z',
              author: 'reviewer',
            },
          },
        },
        {
          number: 44,
          url: 'https://github.com/QwenLM/qwen-code/pull/44',
          state: 'open',
        },
      ],
    });

    const merged = mergeSessionSummary(
      newerCatalogSummary,
      frozenStatusSummary,
      'status',
    );
    // Preserves catalog PR #43 and appends live-only PR #44 when below cap.
    expect(merged.prs?.map((pr) => pr.number)).toEqual([42, 43, 44]);
    expect(merged.prs?.[0]?.state).toBe('merged');
    expect(merged.prs?.[0]?.source).toBe('create');
    // Newer commentsObservedAt with older observedAt advances comment info
    // without regressing checks from passing to failing.
    expect(merged.prs?.[0]?.activity?.checks).toBe('passing');
    expect(merged.prs?.[0]?.activity?.commentsObservedAt).toBe(
      '2026-12-10T06:40:00.000Z',
    );
    expect(merged.prs?.[0]?.activity?.latestComment?.id).toBe('c-new');

    // A newer commentsObservedAt that clears latestComment removes the stale
    // comment rather than leaving a phantom comment attached to the newer stamp.
    const clearedCommentStatus = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/qwenlm/qwen-code/pull/42',
          state: 'open',
          activity: {
            observedAt: '2026-12-10T06:00:00.000Z',
            commentsObservedAt: '2026-12-10T06:50:00.000Z',
            checks: 'failing',
          },
        },
      ],
    });
    const clearedCommentMerged = mergeSessionSummary(
      merged,
      clearedCommentStatus,
      'status',
    );
    expect(clearedCommentMerged.prs?.[0]?.activity?.checks).toBe('passing');
    expect(clearedCommentMerged.prs?.[0]?.activity?.commentsObservedAt).toBe(
      '2026-12-10T06:50:00.000Z',
    );
    expect(
      clearedCommentMerged.prs?.[0]?.activity?.latestComment,
    ).toBeUndefined();

    // R2-1: the daemon only advances commentsObservedAt together with a thread
    // count, so the newer stamp must carry the newer counts, not the older ones.
    // Case A: base observed 3 threads, the newer observation saw none.
    const threadSkewBase = makeSummary('s1', {
      prs: [
        {
          number: 60,
          url: 'https://github.com/example/repo/pull/60',
          state: 'open',
          activity: {
            observedAt: '2026-12-10T06:40:00.000Z',
            commentsObservedAt: '2026-12-10T06:20:00.000Z',
            unresolvedReviewThreads: 3,
            unresolvedReviewThreadsTruncated: true,
          },
        },
      ],
    });
    const threadSkewNewer = makeSummary('s1', {
      prs: [
        {
          number: 60,
          url: 'https://github.com/example/repo/pull/60',
          state: 'open',
          activity: {
            observedAt: '2026-12-10T06:30:00.000Z',
            commentsObservedAt: '2026-12-10T06:30:00.000Z',
          },
        },
      ],
    });
    const skewA = mergeSessionSummary(
      threadSkewBase,
      threadSkewNewer,
      'status',
    );
    expect(skewA.prs?.[0]?.activity?.commentsObservedAt).toBe(
      '2026-12-10T06:30:00.000Z',
    );
    expect(skewA.prs?.[0]?.activity?.unresolvedReviewThreads).toBeUndefined();
    expect(
      skewA.prs?.[0]?.activity?.unresolvedReviewThreadsTruncated,
    ).toBeUndefined();

    // Case B (mirror): the newer observation saw 2 threads and truncation; both
    // the count and the truncated flag must be transplanted onto the base.
    const threadSkewBaseUntruncated = makeSummary('s1', {
      prs: [
        {
          number: 60,
          url: 'https://github.com/example/repo/pull/60',
          state: 'open',
          activity: {
            observedAt: '2026-12-10T06:40:00.000Z',
            commentsObservedAt: '2026-12-10T06:20:00.000Z',
            unresolvedReviewThreads: 1,
          },
        },
      ],
    });
    const threadSkewNewerWithCount = makeSummary('s1', {
      prs: [
        {
          number: 60,
          url: 'https://github.com/example/repo/pull/60',
          state: 'open',
          activity: {
            observedAt: '2026-12-10T06:30:00.000Z',
            commentsObservedAt: '2026-12-10T06:30:00.000Z',
            unresolvedReviewThreads: 2,
            unresolvedReviewThreadsTruncated: true,
          },
        },
      ],
    });
    const skewB = mergeSessionSummary(
      threadSkewBaseUntruncated,
      threadSkewNewerWithCount,
      'status',
    );
    expect(skewB.prs?.[0]?.activity?.unresolvedReviewThreads).toBe(2);
    expect(skewB.prs?.[0]?.activity?.unresolvedReviewThreadsTruncated).toBe(
      true,
    );

    // Mirror arm of mergePrActivity (`usedPrevBase = false`): `/status` carries
    // a strictly newer `observedAt` (and checks/issues) while `prev` holds a
    // strictly newer `commentsObservedAt` with comment + thread counts.
    const mirrorPrev = makeSummary('s1', {
      prs: [
        {
          number: 61,
          url: 'https://github.com/example/repo/pull/61',
          state: 'open',
          issues: [
            { number: 1, url: 'https://github.com/example/repo/issues/1' },
          ],
          activity: {
            observedAt: '2026-12-10T06:10:00.000Z',
            commentsObservedAt: '2026-12-10T06:50:00.000Z',
            checks: 'pending',
            latestComment: {
              id: 'c-prev-newer',
              author: 'alice',
              createdAt: '2026-12-10T06:49:00.000Z',
            },
            unresolvedReviewThreads: 4,
            unresolvedReviewThreadsTruncated: true,
          },
        },
      ],
    });
    const mirrorNext = makeSummary('s1', {
      prs: [
        {
          number: 61,
          url: 'https://github.com/example/repo/pull/61',
          state: 'open',
          issues: [
            { number: 2, url: 'https://github.com/example/repo/issues/2' },
          ],
          activity: {
            observedAt: '2026-12-10T06:40:00.000Z',
            commentsObservedAt: '2026-12-10T06:20:00.000Z',
            checks: 'passing',
            unresolvedReviewThreads: 0,
          },
        },
      ],
    });
    const mirrorMerged = mergeSessionSummary(mirrorPrev, mirrorNext, 'status');
    expect(mirrorMerged.prs?.[0]?.activity?.checks).toBe('passing');
    expect(mirrorMerged.prs?.[0]?.activity?.commentsObservedAt).toBe(
      '2026-12-10T06:50:00.000Z',
    );
    expect(mirrorMerged.prs?.[0]?.activity?.latestComment?.id).toBe(
      'c-prev-newer',
    );
    expect(mirrorMerged.prs?.[0]?.activity?.unresolvedReviewThreads).toBe(4);
    expect(
      mirrorMerged.prs?.[0]?.activity?.unresolvedReviewThreadsTruncated,
    ).toBe(true);
    // `issues` follows the winning observation base (`next` here; `prev` when
    // `usedPrevBase = true`), falling back when the winning side omits `issues`.
    expect(mirrorMerged.prs?.[0]?.issues?.map((i) => i.number)).toEqual([2]);
    const prevWinsIssues = mergeSessionSummary(
      mirrorNext,
      mirrorPrev,
      'status',
    );
    expect(prevWinsIssues.prs?.[0]?.issues?.map((i) => i.number)).toEqual([2]);
    const fallbackIssues = mergeSessionSummary(
      makeSummary('s1', {
        prs: [
          {
            number: 61,
            url: 'https://github.com/example/repo/pull/61',
            state: 'open',
            activity: { observedAt: '2026-12-10T06:40:00.000Z' },
          },
        ],
      }),
      mirrorPrev,
      'status',
    );
    expect(fallbackIssues.prs?.[0]?.issues?.map((i) => i.number)).toEqual([1]);

    // A merged PR with no activity stamp must never reopen when /status carries
    // a bind-time open snapshot with an activity timestamp.
    const mergedNoActivity = makeSummary('s1', {
      prs: [
        {
          number: 50,
          url: 'https://github.com/example/repo/pull/50',
          state: 'merged',
        },
      ],
    });
    const frozenOpenWithActivity = makeSummary('s1', {
      prs: [
        {
          number: 50,
          url: 'https://github.com/example/repo/pull/50',
          state: 'open',
          activity: {
            observedAt: '2026-12-10T06:00:00.000Z',
            checks: 'failing',
          },
        },
      ],
    });
    expect(
      mergeSessionSummary(mergedNoActivity, frozenOpenWithActivity, 'status')
        .prs?.[0]?.state,
    ).toBe('merged');

    // Same-number rebind to another repository: key by number and keep the
    // catalog's rebound URL instead of duplicating as #42 (+1).
    const reboundCatalog = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo-b/pull/42',
          state: 'open',
        },
      ],
    });
    const staleRepoStatus = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo-a/pull/42',
          state: 'open',
        },
      ],
    });
    const reboundMerged = mergeSessionSummary(
      reboundCatalog,
      staleRepoStatus,
      'status',
    );
    expect(reboundMerged.prs).toHaveLength(1);
    expect(reboundMerged.prs?.[0]?.url).toBe(
      'https://github.com/example/repo-b/pull/42',
    );

    // R2-7: when /status carries a provably newer activity stamp for the same
    // number at another repository, its URL must win instead of pinning the
    // stale repository forever.
    const reboundCatalogStamped = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo-b/pull/42',
          state: 'open',
          activity: { observedAt: '2026-12-10T06:00:00.000Z' },
        },
      ],
    });
    const newerOtherRepoStatus = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo-c/pull/42',
          state: 'open',
          activity: { observedAt: '2026-12-10T07:00:00.000Z' },
        },
      ],
    });
    expect(
      mergeSessionSummary(reboundCatalogStamped, newerOtherRepoStatus, 'status')
        .prs?.[0]?.url,
    ).toBe('https://github.com/example/repo-c/pull/42');

    // Equal-stamp cross-repo pair: strict `>` keeps the catalog's rebound URL
    // so a frozen /status snapshot at the same timestamp cannot overwrite it.
    const equalStampOtherRepo = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo-c/pull/42',
          state: 'open',
          activity: { observedAt: '2026-12-10T06:00:00.000Z' },
        },
      ],
    });
    expect(
      mergeSessionSummary(reboundCatalogStamped, equalStampOtherRepo, 'status')
        .prs?.[0]?.url,
    ).toBe('https://github.com/example/repo-b/pull/42');

    // Unstamped catalog rebind vs. newer stamped /status: the cross-URL guard
    // requires BOTH sides observed, so an un-observed prev URL is never
    // displaced by a newer /status stamp.
    expect(
      mergeSessionSummary(reboundCatalog, newerOtherRepoStatus, 'status')
        .prs?.[0]?.url,
    ).toBe('https://github.com/example/repo-b/pull/42');

    // At the 10-PR cap, do not re-append an evicted live-only binding at the tail.
    const tenPrs = Array.from({ length: 10 }, (_, index) => ({
      number: index + 2,
      url: `https://github.com/example/repo/pull/${index + 2}`,
      state: 'open' as const,
    }));
    const cappedPrev = makeSummary('s1', { prs: tenPrs });
    const statusWithEvicted = makeSummary('s1', {
      prs: [
        {
          number: 1,
          url: 'https://github.com/example/repo/pull/1',
          state: 'open',
        },
        tenPrs[9]!,
      ],
    });
    const cappedMerged = mergeSessionSummary(
      cappedPrev,
      statusWithEvicted,
      'status',
    );
    expect(cappedMerged.prs?.map((pr) => pr.number)).toEqual(
      tenPrs.map((pr) => pr.number),
    );

    // R2-6: below the cap, equal-authority unseen live-only bindings may push
    // the merged list past 10; eviction drops the oldest unmatched entries
    // first and keeps the newest 10 in order.
    const ninePrs = Array.from({ length: 9 }, (_, index) => ({
      number: index + 1,
      url: `https://github.com/example/repo/pull/${index + 1}`,
      state: 'open' as const,
    }));
    const threeUnseen = [10, 11, 12].map((n) => ({
      number: n,
      url: `https://github.com/example/repo/pull/${n}`,
      state: 'open' as const,
    }));
    const overflowMerged = mergeSessionSummary(
      makeSummary('s1', { prs: ninePrs }),
      makeSummary('s1', { prs: threeUnseen }),
      'status',
    );
    expect(overflowMerged.prs?.map((pr) => pr.number)).toEqual([
      3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
  });

  it('gates unseen status numbers on the authoritative list size, exactly as the daemon merge does', () => {
    const stamp = (minute: number) =>
      `2026-12-11T06:${String(minute).padStart(2, '0')}:00.000Z`;
    const binding = (
      number: number,
      minute?: number,
      source?: 'create' | 'review',
    ) => ({
      number,
      url: `https://github.com/example/repo/pull/${number}`,
      state: 'open' as const,
      ...(source === undefined ? {} : { source }),
      ...(minute === undefined
        ? {}
        : { activity: { observedAt: stamp(minute) } }),
    });

    // Below the cap an unseen /status number is genuinely the newest binding.
    const nine = makeSummary('s1', {
      prs: Array.from({ length: 9 }, (_, index) => binding(index + 1, index)),
    });
    expect(
      mergeSessionSummary(
        nine,
        makeSummary('s1', { prs: [binding(10, 20)] }),
        'status',
      ).prs?.map((pr) => pr.number),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    // At the cap the server evicts by provenance authority, so the client must
    // not re-admit: the session's own created PR #1 sits at the front while a
    // bind-time-frozen bridge still lists review PR #2, which the sidecar
    // already dropped when #11 was bound.
    const authoritative = makeSummary('s1', {
      prs: [
        binding(1, undefined, 'create'),
        ...Array.from({ length: 9 }, (_, index) =>
          binding(index + 3, index + 10, 'review'),
        ),
      ],
    });
    const frozenBridge = makeSummary('s1', {
      prs: [
        binding(1, undefined, 'create'),
        binding(2, 30, 'review'),
        ...Array.from({ length: 8 }, (_, index) =>
          binding(index + 3, index + 10, 'review'),
        ),
      ],
    });
    const merged = mergeSessionSummary(authoritative, frozenBridge, 'status');
    expect(merged.prs?.map((pr) => pr.number)).toEqual([
      1, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ]);
    expect(merged.prs?.some((pr) => pr.number === 2)).toBe(false);
    expect(merged.prs?.[0]?.source).toBe('create');

    // A freshly observed unseen number is refused at the cap too: the response
    // cannot distinguish it from an evicted one, and the authoritative catalog
    // page (invalidated by the bind route) is what delivers it.
    expect(
      mergeSessionSummary(
        authoritative,
        makeSummary('s1', { prs: [binding(12, 59)] }),
        'status',
      ).prs?.map((pr) => pr.number),
    ).toEqual([1, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it('keeps known bindings when a status response empties or omits prs, and clears the unreadable flag once a healthy list arrives', () => {
    const bound = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'open',
        },
      ],
      prsUnreadable: true,
    });

    // A frozen or sidecar-less daemon answers an empty list; unlike a catalog
    // row that is not an authoritative unbind, so the pill must survive.
    const emptied = mergeSessionSummary(
      bound,
      makeSummary('s1', { prs: [] }),
      'status',
    );
    expect(emptied.prs).toEqual(bound.prs);
    expect(emptied.prsUnreadable).toBeUndefined();

    const omitted = mergeSessionSummary(
      bound,
      makeSummary('s1', { prs: undefined }),
      'status',
    );
    expect(omitted.prs).toEqual(bound.prs);
    expect(omitted.prsUnreadable).toBeUndefined();

    // With nothing known there is nothing to fall back on, so the unreadable
    // warning stays until a readable list arrives.
    const unknown = makeSummary('s1', { prs: [], prsUnreadable: true });
    expect(
      mergeSessionSummary(unknown, makeSummary('s1', { prs: [] }), 'status')
        .prsUnreadable,
    ).toBe(true);

    // A readable list retires the warning; leaving it set would show
    // "bindings unreadable" beside healthy bindings forever.
    const healthy = mergeSessionSummary(
      bound,
      makeSummary('s1', {
        prs: [
          {
            number: 42,
            url: 'https://github.com/example/repo/pull/42',
            state: 'open',
            activity: { observedAt: '2026-12-11T06:30:00.000Z' },
          },
        ],
      }),
      'status',
    );
    expect(healthy.prs?.[0]?.activity?.observedAt).toBe(
      '2026-12-11T06:30:00.000Z',
    );
    expect(healthy.prsUnreadable).toBeUndefined();
  });

  it('reopens a closed PR only when both sides carry observedAt and /status is strictly newer', () => {
    const closedNoActivity = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'closed',
        },
      ],
    });
    const closedPrev = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'closed',
          activity: {
            observedAt: '2026-12-10T06:00:00.000Z',
            headSha: 'a'.repeat(40),
          },
        },
      ],
    });
    const equalStampOpen = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'open',
          activity: {
            observedAt: '2026-12-10T06:00:00.000Z',
            headSha: 'a'.repeat(40),
          },
        },
      ],
    });
    const reopenedNext = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'open',
          activity: {
            observedAt: '2026-12-10T06:45:00.000Z',
            headSha: 'b'.repeat(40),
            checks: 'pending',
          },
        },
      ],
    });

    expect(
      mergeSessionSummary(closedNoActivity, reopenedNext, 'status').prs?.[0]
        ?.state,
    ).toBe('closed');
    expect(
      mergeSessionSummary(closedPrev, equalStampOpen, 'status').prs?.[0]?.state,
    ).toBe('closed');
    const merged = mergeSessionSummary(closedPrev, reopenedNext, 'status');
    expect(merged.prs?.[0]?.state).toBe('open');
    expect(merged.prs?.[0]?.activity?.checks).toBe('pending');
  });

  it('prevents a stale or activity-less /status closed snapshot from overwriting a fresher open or merged binding', () => {
    const openFresher = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'open',
          activity: {
            observedAt: '2026-12-10T06:30:00.000Z',
            checks: 'failing',
            unresolvedReviewThreads: 2,
          },
        },
      ],
    });
    const closedOlder = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'closed',
          activity: { observedAt: '2026-12-10T06:10:00.000Z' },
        },
      ],
    });
    const closedNoActivity = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'closed',
        },
      ],
    });
    const closedNewer = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'closed',
          activity: { observedAt: '2026-12-10T06:45:00.000Z' },
        },
      ],
    });
    const mergedPrev = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'merged',
          activity: { observedAt: '2026-12-10T06:30:00.000Z' },
        },
      ],
    });
    const mergedNoActivity = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'merged',
        },
      ],
    });

    // R6-1: a stale closed /status (whether carrying an older stamp or none at
    // all, as live bridge projections do) must not turn a fresher open PR back
    // into closed and zero out its failing CI / thread attention signals.
    const keptOpenOlder = mergeSessionSummary(
      openFresher,
      closedOlder,
      'status',
    );
    expect(keptOpenOlder.prs?.[0]?.state).toBe('open');
    expect(keptOpenOlder.prs?.[0]?.activity?.checks).toBe('failing');
    expect(keptOpenOlder.prs?.[0]?.activity?.unresolvedReviewThreads).toBe(2);

    expect(
      mergeSessionSummary(openFresher, closedNoActivity, 'status').prs?.[0]
        ?.state,
    ).toBe('open');

    // Positive controls: a strictly newer closed observation does close it, and
    // merged is irreversible in both directions (never demoted to closed, and a
    // merged status always supersedes open).
    expect(
      mergeSessionSummary(openFresher, closedNewer, 'status').prs?.[0]?.state,
    ).toBe('closed');
    expect(
      mergeSessionSummary(mergedPrev, closedNewer, 'status').prs?.[0]?.state,
    ).toBe('merged');
    expect(
      mergeSessionSummary(openFresher, mergedNoActivity, 'status').prs?.[0]
        ?.state,
    ).toBe('merged');

    // When prev carries an observation stamp but no state yet, the guard must
    // still fall back to /status's state instead of returning undefined.
    const statelessPrev = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          activity: { observedAt: '2026-12-10T06:30:00.000Z' },
        },
      ],
    });
    expect(
      mergeSessionSummary(
        statelessPrev,
        makeSummary('s1', {
          prs: [
            {
              number: 42,
              url: 'https://github.com/example/repo/pull/42',
              state: 'open',
            },
          ],
        }),
        'status',
      ).prs?.[0]?.state,
    ).toBe('open');
  });

  it('keys status merges by (number, canonicalUrl) so same-numbered bindings from different repos neither duplicate nor drop', () => {
    const pr = (
      number: number,
      repo: string,
      observedAt?: string,
      checks?: 'passing' | 'failing',
    ) => ({
      number,
      url: `https://github.com/example/${repo}/pull/${number}`,
      state: 'open' as const,
      ...(observedAt
        ? { activity: { observedAt, ...(checks ? { checks } : {}) } }
        : {}),
    });

    // Appending two distinct same-numbered bindings below the cap keeps both.
    const appendedBoth = mergeSessionSummary(
      makeSummary('s1', { prs: [pr(43, 'repo-a')] }),
      makeSummary('s1', { prs: [pr(42, 'repo-a'), pr(42, 'repo-b')] }),
      'status',
    );
    expect(appendedBoth.prs?.map((entry) => entry.url)).toEqual([
      'https://github.com/example/repo-a/pull/43',
      'https://github.com/example/repo-a/pull/42',
      'https://github.com/example/repo-b/pull/42',
    ]);

    // Twin bindings in the catalog merged with one matching URL update only
    // that twin and leave the other repository's binding untouched.
    const twoTwins = makeSummary('s1', {
      prs: [
        pr(42, 'repo-a', '2026-12-10T06:10:00.000Z', 'failing'),
        pr(42, 'repo-b', '2026-12-10T06:10:00.000Z', 'failing'),
      ],
    });
    const matchedOne = mergeSessionSummary(
      twoTwins,
      makeSummary('s1', {
        prs: [pr(42, 'repo-a', '2026-12-10T06:30:00.000Z', 'passing')],
      }),
      'status',
    );
    expect(matchedOne.prs?.map((entry) => entry.url)).toEqual([
      'https://github.com/example/repo-a/pull/42',
      'https://github.com/example/repo-b/pull/42',
    ]);
    expect(matchedOne.prs?.[0]?.activity?.checks).toBe('passing');
    expect(matchedOne.prs?.[1]?.activity?.checks).toBe('failing');

    // A newer third repository with the same PR number must not overwrite both
    // twins into duplicate copies; below the cap all three distinct rows live.
    const withThirdRepo = mergeSessionSummary(
      twoTwins,
      makeSummary('s1', {
        prs: [pr(42, 'repo-c', '2026-12-10T06:40:00.000Z', 'passing')],
      }),
      'status',
    );
    expect(withThirdRepo.prs?.map((entry) => entry.url)).toEqual([
      'https://github.com/example/repo-a/pull/42',
      'https://github.com/example/repo-b/pull/42',
      'https://github.com/example/repo-c/pull/42',
    ]);

    // Identical duplicate keys within /status itself fold into one row.
    const dupInStatus = mergeSessionSummary(
      makeSummary('s1', { prs: [pr(43, 'repo-a')] }),
      makeSummary('s1', {
        prs: [
          pr(42, 'repo-a', '2026-12-10T06:10:00.000Z', 'failing'),
          pr(42, 'repo-a', '2026-12-10T06:20:00.000Z', 'passing'),
        ],
      }),
      'status',
    );
    expect(dupInStatus.prs?.map((entry) => entry.url)).toEqual([
      'https://github.com/example/repo-a/pull/43',
      'https://github.com/example/repo-a/pull/42',
    ]);
    expect(dupInStatus.prs?.[1]?.activity?.checks).toBe('passing');

    // A single prev binding against two distinct /status URLs for the same
    // number must not enter the single-entry rebind branch (which would consume
    // and drop repo-b); all three URLs survive in order below the cap.
    const singlePrevTwoStatusTwins = mergeSessionSummary(
      makeSummary('s1', { prs: [pr(42, 'repo-a')] }),
      makeSummary('s1', { prs: [pr(42, 'repo-b'), pr(42, 'repo-c')] }),
      'status',
    );
    expect(singlePrevTwoStatusTwins.prs?.map((entry) => entry.url)).toEqual([
      'https://github.com/example/repo-a/pull/42',
      'https://github.com/example/repo-b/pull/42',
      'https://github.com/example/repo-c/pull/42',
    ]);

    // A rejected single-entry cross-repo rebind must stay consumed so the
    // append pass below the cap cannot leak the stale URL beside the rebound one.
    const rejectedRebind = mergeSessionSummary(
      makeSummary('s1', {
        prs: [pr(42, 'repo-new', '2026-12-10T06:30:00.000Z', 'passing')],
      }),
      makeSummary('s1', {
        prs: [pr(42, 'repo-old', '2026-12-10T06:10:00.000Z', 'failing')],
      }),
      'status',
    );
    expect(rejectedRebind.prs?.map((entry) => entry.url)).toEqual([
      'https://github.com/example/repo-new/pull/42',
    ]);
  });

  it('returns the previous reference only when every summary field is unchanged, and propagates titleSource / waiting-state updates', () => {
    const prev = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'open',
        },
      ],
    });
    const identicalClone = makeSummary('s1', {
      prs: [
        {
          number: 42,
          url: 'https://github.com/example/repo/pull/42',
          state: 'open',
        },
      ],
    });
    expect(mergeSessionSummary(prev, identicalClone, 'catalog')).toBe(prev);
    expect(mergeSessionSummary(prev, identicalClone, 'status')).toBe(prev);

    const withTitleSource = makeSummary('s1', {
      titleSource: 'manual',
      prs: identicalClone.prs,
    });
    const mergedTitleSource = mergeSessionSummary(
      prev,
      withTitleSource,
      'catalog',
    );
    expect(mergedTitleSource).not.toBe(prev);
    expect(mergedTitleSource.titleSource).toBe('manual');

    const withApproval = makeSummary('s1', {
      isWaitingForPermission: true,
      prs: identicalClone.prs,
    });
    const mergedApproval = mergeSessionSummary(prev, withApproval, 'status');
    expect(mergedApproval).not.toBe(prev);
    expect(mergedApproval.isWaitingForPermission).toBe(true);

    // A summary for a different session replaces `prev` outright without
    // borrowing bindings or display state from the prior session.
    const otherSession = makeSummary('s2', { prs: [] });
    expect(mergeSessionSummary(prev, otherSession, 'status')).toBe(
      otherSession,
    );
  });

  it('clears retryStatus when a catalog or status summary no longer reports retrying', () => {
    const retrying = makeSummary('s1', {
      hasActivePrompt: true,
      retryStatus: {
        attempt: 1,
        maxRetries: 7,
        delayMs: 60_000,
        retryAt: 1_900_000_000_000,
        statusCode: 503,
      },
    });
    for (const source of ['catalog', 'status'] as const) {
      const merged = mergeSessionSummary(
        retrying,
        makeSummary('s1', { hasActivePrompt: false }),
        source,
      );
      expect(merged.retryStatus).toBeUndefined();
    }
  });
});
