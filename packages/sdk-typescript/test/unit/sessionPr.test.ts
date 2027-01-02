/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  MAX_SESSION_PR_APPROVED_BY,
  MAX_SESSION_PR_CHANGES_REQUESTED_BY,
  MAX_SESSION_PR_FAILING_CHECKS,
  MAX_SESSION_PR_UNRESOLVED_THREAD_AUTHORS,
  isDaemonSessionPrInfo,
} from '../../src/daemon/session-pr.js';

describe('isDaemonSessionPrInfo', () => {
  const valid = {
    number: 9517,
    url: 'https://github.com/o/r/pull/9517',
  };

  it('accepts a binding with no state and each enum state', () => {
    expect(isDaemonSessionPrInfo(valid)).toBe(true);
    for (const state of ['open', 'merged', 'closed'] as const) {
      expect(isDaemonSessionPrInfo({ ...valid, state })).toBe(true);
    }
  });

  it('checks both identities on a dependency without rejecting foreign same-number PRs', () => {
    const delivery = { ...valid, source: 'create' };
    const ref = { ...valid, url: 'https://github.com/a/b/pull/9517' };
    expect(isDaemonSessionPrInfo({ ...delivery, dependsOnPrs: [ref] })).toBe(
      true,
    );
    for (const dependsOnPrs of [
      [valid],
      [{ ...ref, number: 2 }],
      [{ ...ref, url: ref.url + '?x' }],
      [{ ...ref, url: 'https://github.com./a/b/pull/9517' }],
      [{ ...ref, url: 'https://github..com/a/b/pull/9517' }],
      [{ ...ref, extra: true }],
      [null],
      'bad',
    ]) {
      expect(isDaemonSessionPrInfo({ ...delivery, dependsOnPrs })).toBe(false);
    }
    expect(
      isDaemonSessionPrInfo({
        ...delivery,
        number: 42,
        dependsOnPrs: [ref],
      }),
    ).toBe(false);
    for (const invalid of [
      { ...delivery, source: 'review', dependsOnPrs: [ref] },
      { ...delivery, role: 'review', dependsOnPrs: [ref] },
      { ...delivery, role: 'verify', dependsOnPrs: [ref] },
      {
        ...delivery,
        role: 'review',
        dependsOnPrsUpdatedAt: '2026-12-29T00:00:00.000Z',
      },
      {
        ...delivery,
        source: 'review',
        dependsOnPrsUpdatedAt: '2026-12-29T00:00:00.000Z',
      },
      { ...delivery, dependsOnPrsUpdatedAt: 'not-a-date' },
      { ...delivery, dependsOnPrsUpdatedAt: 123 },
    ]) {
      expect(isDaemonSessionPrInfo(invalid)).toBe(false);
    }
    expect(
      isDaemonSessionPrInfo({
        ...delivery,
        dependsOnPrsUpdatedAt: '2026-12-29T00:00:00.000Z',
      }),
    ).toBe(true);
  });

  it('accepts only bounded, unique inbox reasons for the activity head', () => {
    const headSha = 'abcdef1';
    const observedAt = '2026-12-10T00:00:00Z';
    const reason = {
      kind: 'ci',
      key: 'ci:1',
      state: 'action',
      evidence: 'checks_failed',
    };
    const summary = {
      headSha,
      observedAt,
      validUntil: '2026-12-10T00:02:00Z',
      complete: true,
      reasons: [reason],
    };
    const accepts = (inboxAttention: unknown) =>
      isDaemonSessionPrInfo({
        ...valid,
        activity: { headSha, observedAt, inboxAttention },
      });
    expect(accepts(summary)).toBe(true);
    expect(accepts(undefined)).toBe(true);
    expect(accepts({ ...summary, headSha: 'abcdef2' })).toBe(false);
    expect(accepts({ ...summary, validUntil: 'bad' })).toBe(false);
    expect(accepts({ ...summary, reasons: [reason, reason] })).toBe(false);
    for (const invalid of [
      { kind: 'other' },
      { key: ' ' },
      { key: 'x'.repeat(257) },
      { state: 'done' },
      { evidence: 1 },
      { evidence: 'unknown_key' },
    ]) {
      expect(
        accepts({ ...summary, reasons: [{ ...reason, ...invalid }] }),
      ).toBe(false);
    }
  });

  it('rejects a state outside the enum', () => {
    // A dropped or inverted state clause would change what
    // DaemonClient's `body.prs.filter(isDaemonSessionPrInfo)` and the
    // events.ts `prs` payload check accept — bindings would silently
    // vanish for SDK consumers.
    expect(isDaemonSessionPrInfo({ ...valid, state: 'draft' })).toBe(false);
  });

  it('accepts an issue snapshot and rejects malformed issues', () => {
    const issue = { number: 7, url: 'https://github.com/o/r/issues/7' };
    expect(isDaemonSessionPrInfo({ ...valid, issues: [] })).toBe(true);
    // A state-less issue (older sidecar) is served by the daemon and must
    // not drop the whole binding here.
    expect(isDaemonSessionPrInfo({ ...valid, issues: [issue] })).toBe(true);
    const issues = (length: number) =>
      Array.from({ length }, (_, index) => ({ ...issue, number: index + 1 }));
    expect(isDaemonSessionPrInfo({ ...valid, issues: issues(10) })).toBe(true);
    expect(isDaemonSessionPrInfo({ ...valid, issues: issues(11) })).toBe(false);
    // Control characters would forge the daemon's audit line.
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        issues: [{ ...issue, url: `${issue.url}\u0007` }],
      }),
    ).toBe(false);
    for (const state of ['open', 'completed', 'not_planned'] as const) {
      expect(
        isDaemonSessionPrInfo({ ...valid, issues: [{ ...issue, state }] }),
      ).toBe(true);
    }
    // Issue urls render as links too, so the same url gate applies.
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        issues: [{ ...issue, url: 'javascript:alert(1)' }],
      }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        issues: [{ ...issue, state: 'closed' }],
      }),
    ).toBe(false);
    expect(isDaemonSessionPrInfo({ ...valid, issues: [{ number: 7 }] })).toBe(
      false,
    );
    expect(
      isDaemonSessionPrInfo({ ...valid, issues: [{ ...issue, number: 0 }] }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({ ...valid, issues: [{ ...issue, number: 1.5 }] }),
    ).toBe(false);
    expect(isDaemonSessionPrInfo({ ...valid, issues: [null] })).toBe(false);
    expect(isDaemonSessionPrInfo({ ...valid, issues: {} })).toBe(false);
  });

  it('accepts activity snapshots and rejects malformed activity', () => {
    const activity = {
      observedAt: '2026-12-01T10:00:00Z',
      commentsObservedAt: '2026-12-01T10:00:00Z',
      headSha: 'a'.repeat(40),
      isDraft: false,
      mergeable: 'conflicting' as const,
      mergeStateStatus: 'blocked' as const,
      checks: 'failing' as const,
      reviewDecision: 'changes_requested' as const,
      failingChecks: ['CI / unit'],
      failingChecksTotal: 8,
      pendingChecks: ['CI / e2e'],
      pendingChecksTotal: 3,
      unresolvedReviewThreads: 3,
      unresolvedReviewThreadsTruncated: true,
      latestComment: {
        id: 'PRRC_1',
        createdAt: '2026-12-01T09:59:00Z',
        author: 'octocat',
      },
    };
    expect(isDaemonSessionPrInfo({ ...valid, activity })).toBe(true);
    for (const status of [
      'behind',
      'blocked',
      'clean',
      'dirty',
      'draft',
      'has_hooks',
      'unknown',
      'unstable',
    ] as const) {
      expect(
        isDaemonSessionPrInfo({
          ...valid,
          activity: {
            observedAt: activity.observedAt,
            mergeStateStatus: status,
          },
        }),
      ).toBe(true);
    }
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: {
          observedAt: activity.observedAt,
          unresolvedReviewThreads: 3,
        },
      }),
    ).toBe(true);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: { ...activity, isDraft: 'yes' },
      }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: { ...activity, mergeStateStatus: 'ready' },
      }),
    ).toBe(false);
    for (const badCount of [0, -1, 1.5, 10_001]) {
      expect(
        isDaemonSessionPrInfo({
          ...valid,
          activity: { ...activity, unresolvedReviewThreads: badCount },
        }),
      ).toBe(false);
    }
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: {
          observedAt: activity.observedAt,
          unresolvedReviewThreadsTruncated: true,
        },
      }),
    ).toBe(true);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: {
          ...activity,
          unresolvedReviewThreadsTruncated: false,
        },
      }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: { ...activity, commentsObservedAt: 'not-a-date' },
      }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: { observedAt: 'invalid' },
      }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: { ...activity, mergeable: 'dirty' },
      }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: { ...activity, reviewDecision: 'commented' },
      }),
    ).toBe(false);
    // Pin the literal cap value mirrored by the daemon-side watch store (5).
    expect(MAX_SESSION_PR_FAILING_CHECKS).toBe(5);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: {
          ...activity,
          failingChecks: Array.from(
            { length: MAX_SESSION_PR_FAILING_CHECKS },
            (_, i) => `check-${i + 1}`,
          ),
        },
      }),
    ).toBe(true);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: {
          ...activity,
          failingChecks: Array.from(
            { length: MAX_SESSION_PR_FAILING_CHECKS + 1 },
            (_, i) => `check-${i + 1}`,
          ),
        },
      }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: {
          ...activity,
          latestComment: { id: 'x\u0007', createdAt: '2026-12-01T09:59:00Z' },
        },
      }),
    ).toBe(false);
    // Reject invalid checks, non-hex/short headSha, out-of-range failingChecksTotal,
    // and empty/overlong/control-bearing latestComment.author (R5-5).
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: { ...activity, checks: 'broken' },
      }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: { ...activity, headSha: 'not-a-sha' },
      }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: { ...activity, headSha: 'abcdef' },
      }),
    ).toBe(false);
    for (const badTotal of [0, -1, 1.5, 10_001]) {
      expect(
        isDaemonSessionPrInfo({
          ...valid,
          activity: { ...activity, failingChecksTotal: badTotal },
        }),
      ).toBe(false);
    }
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: {
          ...activity,
          pendingChecks: Array.from(
            { length: MAX_SESSION_PR_FAILING_CHECKS + 1 },
            (_, i) => `pending-${i + 1}`,
          ),
        },
      }),
    ).toBe(false);
    for (const badTotal of [0, -1, 1.5, 10_001]) {
      expect(
        isDaemonSessionPrInfo({
          ...valid,
          activity: { ...activity, pendingChecksTotal: badTotal },
        }),
      ).toBe(false);
    }
    for (const badAuthor of ['', 'x'.repeat(101), 'bad\nuser']) {
      expect(
        isDaemonSessionPrInfo({
          ...valid,
          activity: {
            ...activity,
            latestComment: {
              id: 'IC_ok',
              createdAt: '2026-12-01T09:59:00Z',
              author: badAuthor,
            },
          },
        }),
      ).toBe(false);
    }
  });

  it('validates approvedBy and approvedByTotal bounds', () => {
    expect(MAX_SESSION_PR_APPROVED_BY).toBe(5);
    const activity = {
      observedAt: '2026-12-11T02:41:50Z',
      reviewDecision: 'approved' as const,
      approvedBy: ['yiliang114', 'qwen-code-review-bot'],
      approvedByTotal: 6,
    };
    expect(isDaemonSessionPrInfo({ ...valid, activity })).toBe(true);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: {
          ...activity,
          approvedBy: Array.from(
            { length: MAX_SESSION_PR_APPROVED_BY + 1 },
            (_, i) => `reviewer-${i + 1}`,
          ),
        },
      }),
    ).toBe(false);
    for (const badLogin of ['', 'x'.repeat(101), 'bad\nuser']) {
      expect(
        isDaemonSessionPrInfo({
          ...valid,
          activity: { ...activity, approvedBy: [badLogin] },
        }),
      ).toBe(false);
    }
    for (const badTotal of [0, -1, 1.5, 10_001]) {
      expect(
        isDaemonSessionPrInfo({
          ...valid,
          activity: { ...activity, approvedByTotal: badTotal },
        }),
      ).toBe(false);
    }
  });

  it('validates changesRequestedBy and unresolvedReviewThreadAuthors bounds', () => {
    expect(MAX_SESSION_PR_CHANGES_REQUESTED_BY).toBe(5);
    expect(MAX_SESSION_PR_UNRESOLVED_THREAD_AUTHORS).toBe(5);
    const activity = {
      observedAt: '2026-12-21T02:41:50Z',
      reviewDecision: 'changes_requested' as const,
      changesRequestedBy: ['qwen-code-review-bot', 'alice'],
      changesRequestedByTotal: 6,
      unresolvedReviewThreads: 13,
      unresolvedReviewThreadAuthors: [
        { author: 'qwen-code-review-bot', count: 11 },
        { author: 'alice', count: 2 },
      ],
      unresolvedReviewThreadAuthorsTotal: 6,
    };
    expect(isDaemonSessionPrInfo({ ...valid, activity })).toBe(true);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: { ...activity, changesRequestedBy: [] },
      }),
    ).toBe(true);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: {
          ...activity,
          changesRequestedBy: Array.from(
            { length: MAX_SESSION_PR_CHANGES_REQUESTED_BY + 1 },
            (_, i) => `reviewer-${i + 1}`,
          ),
        },
      }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: { ...activity, changesRequestedBy: ['bad\nuser'] },
      }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: { ...activity, changesRequestedByTotal: 0 },
      }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: { ...activity, unresolvedReviewThreadAuthors: [] },
      }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: {
          ...activity,
          unresolvedReviewThreadAuthors: Array.from(
            { length: MAX_SESSION_PR_UNRESOLVED_THREAD_AUTHORS + 1 },
            (_, i) => ({ author: `author-${i + 1}`, count: 1 }),
          ),
        },
      }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: {
          observedAt: activity.observedAt,
          unresolvedReviewThreadAuthors: [{ author: 'alice', count: 1 }],
        },
      }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: {
          ...activity,
          unresolvedReviewThreadAuthors: [{ author: 'alice', count: 0 }],
        },
      }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: {
          ...activity,
          unresolvedReviewThreadAuthors: [
            { author: 'alice', count: 1, extra: 'nope' } as unknown as {
              author: string;
              count: number;
            },
          ],
        },
      }),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        activity: { ...activity, unresolvedReviewThreadAuthorsTotal: 0 },
      }),
    ).toBe(false);
  });

  it('rejects malformed numbers and urls', () => {
    expect(isDaemonSessionPrInfo({ ...valid, number: 0 })).toBe(false);
    expect(isDaemonSessionPrInfo({ ...valid, number: 1.5 })).toBe(false);
    expect(
      isDaemonSessionPrInfo({ ...valid, url: 'javascript:alert(1)' }),
    ).toBe(false);
    expect(isDaemonSessionPrInfo(null)).toBe(false);
  });

  it('accepts absent and well-formed branch refs', () => {
    expect(isDaemonSessionPrInfo(valid)).toBe(true);
    expect(
      isDaemonSessionPrInfo({
        ...valid,
        headRefName: 'feat/a',
        baseRefName: 'main',
      }),
    ).toBe(true);
    expect(
      isDaemonSessionPrInfo({ ...valid, headRefName: 'x'.repeat(255) }),
    ).toBe(true);
  });

  it('rejects empty, overlong, non-string and control-character refs', () => {
    for (const key of ['headRefName', 'baseRefName'] as const) {
      for (const bad of [
        '',
        'x'.repeat(256),
        'feat/a\n',
        'feat\u0000a',
        'feat\u007fa',
        7,
        null,
        {},
      ]) {
        expect(isDaemonSessionPrInfo({ ...valid, [key]: bad })).toBe(false);
      }
    }
  });
});
