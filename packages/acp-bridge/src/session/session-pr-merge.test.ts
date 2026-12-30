/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { SessionPrInfo } from '../bridgeTypes.js';
import {
  mergeSessionPrsFromSidecar,
  reconcileSessionPrList,
  recordSessionPrWrite,
} from './session-pr-merge.js';

const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/20427';

function pr(overrides: Partial<SessionPrInfo> = {}): SessionPrInfo {
  return {
    number: 20427,
    url: PR_URL,
    state: 'open',
    source: 'create',
    ...overrides,
  };
}

describe('mergeSessionPrsFromSidecar', () => {
  it('takes explicit dependencies, update markers and clears from disk', () => {
    const marker = '2026-12-29T00:00:00.000Z';
    const bound = pr({
      dependsOnPrs: [{ number: 1, url: 'https://github.com/o/r/pull/1' }],
      dependsOnPrsUpdatedAt: marker,
    });
    expect(mergeSessionPrsFromSidecar([pr()], [bound])).toEqual([bound]);
    expect(
      mergeSessionPrsFromSidecar([pr({ url: `${PR_URL}/` })], [bound]),
    ).toEqual([bound]);
    expect(mergeSessionPrsFromSidecar([bound], [pr()])).toEqual([pr()]);
    const cleared = pr({ dependsOnPrsUpdatedAt: marker });
    expect(mergeSessionPrsFromSidecar([bound], [cleared])).toEqual([cleared]);
  });

  it('matches live and sidecar bindings across URL variants', () => {
    const live = pr({
      state: 'open',
      activity: { observedAt: '2026-12-14T04:00:00.000Z' },
    });
    const sidecar = pr({
      url: `${PR_URL}/files`,
      state: 'merged',
      role: 'fix',
      activity: { observedAt: '2026-12-14T03:00:00.000Z' },
    });
    expect(mergeSessionPrsFromSidecar([live], [sidecar])).toEqual([
      expect.objectContaining({
        number: 20427,
        url: PR_URL,
        state: 'merged',
        role: 'fix',
      }),
    ]);
  });

  it('keeps an unpersisted unbind suppressed across URL variants', () => {
    const entry: { prs?: SessionPrInfo[] } = {};
    recordSessionPrWrite(entry, 'unbind', {
      number: 20427,
      url: `${PR_URL}/files`,
    });
    reconcileSessionPrList(entry, [pr()]);
    expect(entry.prs).toBeUndefined();
  });

  it('hydrates from sidecar when live bindings are empty', () => {
    const sidecar = [
      pr({
        activity: {
          observedAt: '2026-12-14T03:30:00.000Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
        },
      }),
    ];
    expect(mergeSessionPrsFromSidecar(undefined, sidecar)).toEqual(sidecar);
    expect(mergeSessionPrsFromSidecar([], sidecar)).toEqual(sidecar);
  });

  it('replaces stale in-memory snapshot with fresher sidecar activity and thread counts', () => {
    const live = [
      pr({
        activity: {
          observedAt: '2026-12-14T00:00:00.000Z',
          commentsObservedAt: '2026-12-14T00:00:00.000Z',
          headSha: '1'.repeat(40),
          checks: 'failing',
          failingChecks: ['CI / unit'],
          unresolvedReviewThreads: 4,
        },
      }),
    ];
    const sidecar = [
      pr({
        headRefName: 'feat/ops',
        baseRefName: 'main',
        issues: [
          {
            number: 19900,
            url: 'https://github.com/QwenLM/qwen-code/issues/19900',
            state: 'open',
          },
        ],
        activity: {
          observedAt: '2026-12-14T03:30:00.000Z',
          commentsObservedAt: '2026-12-14T03:30:00.000Z',
          headSha: '2'.repeat(40),
          checks: 'passing',
        },
      }),
    ];

    expect(mergeSessionPrsFromSidecar(live, sidecar)).toEqual([
      pr({
        headRefName: 'feat/ops',
        baseRefName: 'main',
        issues: sidecar[0]!.issues,
        activity: sidecar[0]!.activity,
      }),
    ]);
  });

  it('keeps fresher in-memory snapshot when sidecar observedAt is older', () => {
    const live = [
      pr({
        headRefName: 'feat/newer',
        activity: {
          observedAt: '2026-12-14T04:00:00.000Z',
          commentsObservedAt: '2026-12-14T04:00:00.000Z',
          headSha: 'f'.repeat(40),
          checks: 'passing',
        },
      }),
    ];
    const sidecar = [
      pr({
        headRefName: 'feat/older',
        activity: {
          observedAt: '2026-12-14T03:00:00.000Z',
          commentsObservedAt: '2026-12-14T03:00:00.000Z',
          headSha: '0'.repeat(40),
          checks: 'failing',
          unresolvedReviewThreads: 2,
        },
      }),
    ];

    expect(mergeSessionPrsFromSidecar(live, sidecar)).toEqual(live);
  });

  it('merges newer commentsObservedAt atomically even when base observedAt is newer on the other side', () => {
    const live = [
      pr({
        activity: {
          observedAt: '2026-12-14T04:00:00.000Z',
          commentsObservedAt: '2026-12-14T03:00:00.000Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
          unresolvedReviewThreads: 3,
          unresolvedReviewThreadsTruncated: true,
        },
      }),
    ];
    const sidecar = [
      pr({
        activity: {
          observedAt: '2026-12-14T03:30:00.000Z',
          commentsObservedAt: '2026-12-14T04:05:00.000Z',
          headSha: 'b'.repeat(40),
          checks: 'pending',
          unresolvedReviewThreads: 1,
          latestComment: {
            id: 'IC_1',
            createdAt: '2026-12-14T04:04:00.000Z',
            author: 'reviewer',
          },
        },
      }),
    ];

    const [merged] = mergeSessionPrsFromSidecar(live, sidecar);
    expect(merged?.activity).toEqual({
      observedAt: '2026-12-14T04:00:00.000Z',
      commentsObservedAt: '2026-12-14T04:05:00.000Z',
      headSha: 'a'.repeat(40),
      checks: 'passing',
      unresolvedReviewThreads: 1,
      latestComment: {
        id: 'IC_1',
        createdAt: '2026-12-14T04:04:00.000Z',
        author: 'reviewer',
      },
    });
  });

  it('clears stale comment fields when the newer sidecar comments snapshot omits them', () => {
    const live = [
      pr({
        activity: {
          observedAt: '2026-12-14T04:00:00.000Z',
          commentsObservedAt: '2026-12-14T03:00:00.000Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
          unresolvedReviewThreads: 3,
          unresolvedReviewThreadsTruncated: true,
          latestComment: {
            id: 'IC_1',
            createdAt: '2026-12-14T03:00:00.000Z',
            author: 'reviewer',
          },
        },
      }),
    ];
    const sidecar = [
      pr({
        activity: {
          observedAt: '2026-12-14T03:30:00.000Z',
          commentsObservedAt: '2026-12-14T04:05:00.000Z',
          headSha: 'b'.repeat(40),
          checks: 'pending',
        },
      }),
    ];

    const [merged] = mergeSessionPrsFromSidecar(live, sidecar);
    expect(merged?.activity).toEqual({
      observedAt: '2026-12-14T04:00:00.000Z',
      commentsObservedAt: '2026-12-14T04:05:00.000Z',
      headSha: 'a'.repeat(40),
      checks: 'passing',
    });
  });

  it('adopts newer comment fields from the live side while keeping the newer sidecar base', () => {
    const live = [
      pr({
        activity: {
          observedAt: '2026-12-14T03:30:00.000Z',
          commentsObservedAt: '2026-12-14T04:05:00.000Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
          unresolvedReviewThreads: 1,
          latestComment: {
            id: 'IC_2',
            createdAt: '2026-12-14T04:04:00.000Z',
            author: 'reviewer',
          },
        },
      }),
    ];
    const sidecar = [
      pr({
        activity: {
          observedAt: '2026-12-14T04:00:00.000Z',
          commentsObservedAt: '2026-12-14T03:00:00.000Z',
          headSha: 'b'.repeat(40),
          checks: 'pending',
          unresolvedReviewThreads: 4,
        },
      }),
    ];

    const [merged] = mergeSessionPrsFromSidecar(live, sidecar);
    expect(merged?.activity).toEqual({
      observedAt: '2026-12-14T04:00:00.000Z',
      commentsObservedAt: '2026-12-14T04:05:00.000Z',
      headSha: 'b'.repeat(40),
      checks: 'pending',
      unresolvedReviewThreads: 1,
      latestComment: {
        id: 'IC_2',
        createdAt: '2026-12-14T04:04:00.000Z',
        author: 'reviewer',
      },
    });
  });

  it('advances open live binding to merged or closed and drops stale open-era activity', () => {
    const live = [
      pr({
        state: 'open',
        activity: {
          observedAt: '2026-12-14T02:00:00.000Z',
          headSha: 'a'.repeat(40),
          checks: 'failing',
          unresolvedReviewThreads: 2,
        },
      }),
    ];

    const mergedResult = mergeSessionPrsFromSidecar(live, [
      pr({ state: 'merged' }),
    ]);
    expect(mergedResult).toEqual([pr({ state: 'merged' })]);
    expect(mergedResult[0]?.activity).toBeUndefined();

    const closedResult = mergeSessionPrsFromSidecar(live, [
      pr({ state: 'closed' }),
    ]);
    expect(closedResult).toEqual([pr({ state: 'closed' })]);
    expect(closedResult[0]?.activity).toBeUndefined();
  });

  it('never regresses merged live state back to open from a stale sidecar', () => {
    const live = [pr({ state: 'merged' })];
    const sidecar = [
      pr({
        state: 'open',
        activity: {
          observedAt: '2026-12-14T03:00:00.000Z',
          checks: 'pending',
        },
      }),
    ];
    expect(mergeSessionPrsFromSidecar(live, sidecar)).toEqual([
      pr({ state: 'merged' }),
    ]);
  });

  it('clears persisted live bindings on an explicit empty sidecar tombstone', () => {
    const live = [pr()];
    expect(
      mergeSessionPrsFromSidecar(live, [], { preserveLiveOnly: false }),
    ).toEqual([]);
  });

  it('preserves unpersisted live writes against empty tombstones and lagging sidecars', () => {
    const existing = pr({
      number: 100,
      url: 'https://github.com/QwenLM/qwen-code/pull/100',
      activity: { observedAt: '2026-12-14T01:00:00.000Z', checks: 'pending' },
    });
    const freshUnpersisted = pr({
      number: 200,
      url: 'https://github.com/QwenLM/qwen-code/pull/200',
      state: 'open',
      role: 'fix',
    });

    // Empty tombstone must not drop an unpersisted metadata bind.
    expect(
      mergeSessionPrsFromSidecar([freshUnpersisted], [], {
        preserveLiveOnly: true,
      }),
    ).toEqual([freshUnpersisted]);

    // Refreshed sidecar for #100 still updates #100 while preserving unpersisted #200.
    const refreshed100 = pr({
      number: 100,
      url: 'https://github.com/QwenLM/qwen-code/pull/100',
      activity: { observedAt: '2026-12-14T03:00:00.000Z', checks: 'passing' },
    });
    expect(
      mergeSessionPrsFromSidecar([existing, freshUnpersisted], [refreshed100], {
        preserveLiveOnly: true,
      }),
    ).toEqual([refreshed100, freshUnpersisted]);
  });

  it('preserves higher source authority and unpersisted role clears', () => {
    const live = [pr({ source: 'create', role: undefined })];
    const sidecar = [
      pr({
        source: 'review',
        role: 'review',
        activity: { observedAt: '2026-12-14T03:00:00.000Z', checks: 'passing' },
      }),
    ];

    const unpersisted = mergeSessionPrsFromSidecar(live, sidecar, {
      preserveLiveOnly: true,
    });
    expect(unpersisted[0]?.source).toBe('create');
    expect(unpersisted[0]?.role).toBeUndefined();
    expect(unpersisted[0]?.activity?.checks).toBe('passing');

    const persisted = mergeSessionPrsFromSidecar(live, sidecar, {
      preserveLiveOnly: false,
    });
    expect(persisted[0]?.source).toBe('create');
    expect(persisted[0]?.role).toBe('review');
  });

  it('preserves an unpersisted live state reopen over a stale activity-less closed sidecar', () => {
    const live = [pr({ state: 'open' })];
    const sidecar = [pr({ state: 'closed' })];

    expect(
      mergeSessionPrsFromSidecar(live, sidecar, { preserveLiveOnly: true })[0]
        ?.state,
    ).toBe('open');
    expect(
      mergeSessionPrsFromSidecar(live, sidecar, { preserveLiveOnly: false })[0]
        ?.state,
    ).toBe('closed');
  });

  it('keeps an unpersisted closed live binding closed when a stale open sidecar has fresher activity timestamps', () => {
    const live = [
      pr({
        state: 'closed',
        activity: {
          observedAt: '2026-12-14T04:00:00.000Z',
          headSha: 'a'.repeat(40),
        },
      }),
    ];
    const sidecar = [
      pr({
        state: 'open',
        activity: {
          observedAt: '2026-12-14T05:00:00.000Z',
          headSha: 'b'.repeat(40),
        },
      }),
    ];

    const [unpersisted] = mergeSessionPrsFromSidecar(live, sidecar, {
      preserveLiveOnly: true,
    });
    expect(unpersisted?.state).toBe('closed');
    expect(unpersisted?.activity?.observedAt).toBe('2026-12-14T04:00:00.000Z');
    expect(
      mergeSessionPrsFromSidecar(live, sidecar, { preserveLiveOnly: false })[0]
        ?.state,
    ).toBe('open');
  });

  it('advances an unpersisted open binding to closed when the sidecar activity is fresher', () => {
    const live = [
      pr({
        state: 'open',
        activity: {
          observedAt: '2026-12-14T04:00:00.000Z',
          headSha: 'a'.repeat(40),
        },
      }),
    ];
    const sidecar = [
      pr({
        state: 'closed',
        activity: {
          observedAt: '2026-12-14T05:00:00.000Z',
          headSha: 'b'.repeat(40),
        },
      }),
    ];

    const [merged] = mergeSessionPrsFromSidecar(live, sidecar, {
      preserveLiveOnly: true,
    });
    expect(merged?.state).toBe('closed');
    expect(merged?.activity?.observedAt).toBe('2026-12-14T05:00:00.000Z');
    expect(merged?.activity?.headSha).toBe('b'.repeat(40));
  });

  it('handles same-number rebind across repositories without clobbering unpersisted writes', () => {
    const live = [
      pr({
        number: 42,
        url: 'https://github.com/org-b/repo/pull/42',
      }),
    ];
    const sidecar = [
      pr({
        number: 42,
        url: 'https://github.com/org-a/repo/pull/42',
        activity: { observedAt: '2026-12-14T02:00:00.000Z' },
      }),
    ];

    expect(
      mergeSessionPrsFromSidecar(live, sidecar, { preserveLiveOnly: true })[0]
        ?.url,
    ).toBe('https://github.com/org-b/repo/pull/42');

    expect(
      mergeSessionPrsFromSidecar(live, sidecar, { preserveLiveOnly: false })[0]
        ?.url,
    ).toBe('https://github.com/org-a/repo/pull/42');

    const liveFresher = pr({
      number: 42,
      url: 'https://github.com/org-b/repo/pull/42',
      activity: { observedAt: '2026-12-14T04:00:00.000Z' },
    });
    expect(
      mergeSessionPrsFromSidecar([liveFresher], sidecar, {
        preserveLiveOnly: false,
      })[0]?.url,
    ).toBe('https://github.com/org-b/repo/pull/42');
  });

  it('follows an activity-less sidecar rebind across repositories even when live carries an older observation', () => {
    const live = [
      pr({
        number: 42,
        url: 'https://github.com/org-a/repo/pull/42',
        activity: { observedAt: '2026-12-14T04:00:00.000Z' },
      }),
    ];
    const sidecar = [
      pr({
        number: 42,
        url: 'https://github.com/org-b/repo/pull/42',
      }),
    ];

    const [rebound] = mergeSessionPrsFromSidecar(live, sidecar, {
      preserveLiveOnly: false,
    });
    expect(rebound?.url).toBe('https://github.com/org-b/repo/pull/42');
    expect(rebound?.activity).toBeUndefined();

    expect(
      mergeSessionPrsFromSidecar(live, sidecar, { preserveLiveOnly: true })[0]
        ?.url,
    ).toBe('https://github.com/org-a/repo/pull/42');
  });

  it('never demotes a source-less live binding to review provenance and keeps a defined live source when the sidecar omits it', () => {
    const sourceLessLive = pr({ source: undefined });
    const reviewSidecar = pr({
      source: 'review',
      activity: { observedAt: '2026-12-14T03:00:00.000Z' },
    });
    expect(
      mergeSessionPrsFromSidecar([sourceLessLive], [reviewSidecar])[0]?.source,
    ).toBeUndefined();

    const reviewLive = pr({
      source: 'review',
      activity: { observedAt: '2026-12-14T04:00:00.000Z' },
    });
    const sourceLessSidecar = pr({ source: undefined });
    expect(
      mergeSessionPrsFromSidecar([reviewLive], [sourceLessSidecar])[0]?.source,
    ).toBe('review');
  });

  it('does not resurrect a persisted role clear when live activity is fresher', () => {
    const live = [
      pr({
        role: 'review',
        activity: { observedAt: '2026-12-14T04:00:00.000Z' },
      }),
    ];
    const sidecar = [pr({ role: undefined })];

    expect(mergeSessionPrsFromSidecar(live, sidecar)[0]?.role).toBeUndefined();
    expect(
      mergeSessionPrsFromSidecar(live, sidecar, { preserveLiveOnly: true })[0]
        ?.role,
    ).toBe('review');
  });

  it('caps overflow by provenance authority so unpersisted weak binds do not evict persisted strong ones', () => {
    const sidecar = Array.from({ length: 10 }, (_, index) =>
      pr({
        number: 1000 + index,
        url: `https://github.com/QwenLM/qwen-code/pull/${1000 + index}`,
        source: index === 0 ? 'worktree' : 'create',
      }),
    );
    const unpersistedWeak = pr({
      number: 2000,
      url: 'https://github.com/QwenLM/qwen-code/pull/2000',
      source: 'review',
    });

    const withLiveOnly = mergeSessionPrsFromSidecar(
      [unpersistedWeak],
      sidecar,
      { preserveLiveOnly: true },
    );
    expect(withLiveOnly).toHaveLength(10);
    expect(withLiveOnly.map((entry) => entry.number)).toEqual(
      sidecar.map((entry) => entry.number),
    );
    expect(withLiveOnly[0]?.source).toBe('worktree');
  });

  it('carries reviewer attribution and verification atomically when the other snapshot has newer commentsObservedAt', () => {
    const live = [
      pr({
        activity: {
          observedAt: '2026-12-21T02:00:00.000Z',
          commentsObservedAt: '2026-12-21T01:00:00.000Z',
          reviewDecision: 'changes_requested',
          approvedBy: ['stale-approver'],
          changesRequestedBy: ['stale-blocker'],
          unresolvedReviewThreads: 1,
          unresolvedReviewThreadAuthors: [{ author: 'stale-author', count: 1 }],
        },
      }),
    ];
    const sidecar = [
      pr({
        activity: {
          observedAt: '2026-12-21T01:30:00.000Z',
          commentsObservedAt: '2026-12-21T01:55:00.000Z',
          reviewDecision: 'changes_requested',
          approvedBy: [],
          changesRequestedBy: ['qwen-code-review-bot'],
          unresolvedReviewThreads: 13,
          unresolvedReviewThreadAuthors: [
            { author: 'qwen-code-review-bot', count: 13 },
          ],
          verification: {
            status: 'passed',
            updatedAt: '2026-12-21T01:54:00.000Z',
          },
        },
      }),
    ];

    const merged = mergeSessionPrsFromSidecar(live, sidecar)[0]?.activity;
    expect(merged?.observedAt).toBe('2026-12-21T02:00:00.000Z');
    expect(merged?.commentsObservedAt).toBe('2026-12-21T01:55:00.000Z');
    expect(merged?.approvedBy).toEqual([]);
    expect(merged?.changesRequestedBy).toEqual(['qwen-code-review-bot']);
    expect(merged?.unresolvedReviewThreads).toBe(13);
    expect(merged?.unresolvedReviewThreadAuthors).toEqual([
      { author: 'qwen-code-review-bot', count: 13 },
    ]);
    expect(merged?.verification?.status).toBe('passed');
  });
});
