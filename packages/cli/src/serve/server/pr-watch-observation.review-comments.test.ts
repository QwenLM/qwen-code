/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import type { SessionPrBindingSummary } from '../routes/session-pr-bindings.js';
import {
  detectPrTransitions,
  observeWorkspacePrBindings,
  type PrWatchObservation,
} from './pr-watch-observation.js';
import {
  parsePrWatchState,
  readPrWatchState,
  writePrWatchState,
  type PrTransitionType,
  type PrWatchIdentity,
  type PrWatchState,
} from './pr-watch-store.js';
import { isNoisePrWatchComment } from './pr-watch-signal-filter.js';

const PR: PrWatchIdentity = {
  host: 'github.com',
  repo: 'acme/app',
  number: 42,
};

const T1 = '2026-12-17T10:00:00.000Z';
const T2 = '2026-12-17T10:05:00.000Z';
const T3 = '2026-12-17T10:10:00.000Z';
const T4 = '2026-12-17T10:15:00.000Z';

function baseObservation(
  overrides: Partial<PrWatchObservation> = {},
): PrWatchObservation {
  return {
    state: 'open',
    title: 'Add PR watch review events',
    headSha: 'aaa111',
    checks: 'passing',
    mergeable: 'mergeable',
    reviewDecision: 'review_required',
    unresolvedReviewThreads: 0,
    latestComment: null,
    ...overrides,
  };
}

describe('review and comment PR watch transitions', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('initialises silently on first observation even with changes_requested, unresolved threads, and comments', () => {
    const first = detectPrTransitions(
      PR,
      undefined,
      baseObservation({
        reviewDecision: 'changes_requested',
        unresolvedReviewThreads: 3,
        latestComment: {
          id: 'IC_old',
          createdAt: '2026-12-17T09:00:00.000Z',
          author: 'reviewer',
        },
      }),
      T1,
      new Set<PrTransitionType>([
        'review_changes_requested',
        'unresolved_review_threads',
        'new_comment',
      ]),
    );
    expect(first.transitions).toEqual([]);
    expect(first.state.pending).toBeUndefined();
    expect(first.state.reviewDecision).toBe('changes_requested');
    expect(first.state.unresolvedReviewThreads).toBe(3);
    expect(first.state.commentsObservedAt).toBe(T1);
  });

  it('fires review_changes_requested on edge into changes_requested, stays quiet on repeat polls, and re-fires on a newer head', () => {
    const events = new Set<PrTransitionType>(['review_changes_requested']);
    const baseline = detectPrTransitions(
      PR,
      undefined,
      baseObservation(),
      T1,
      events,
    );

    const edge = detectPrTransitions(
      PR,
      baseline.state,
      baseObservation({ reviewDecision: 'changes_requested' }),
      T2,
      events,
    );
    expect(edge.transitions).toHaveLength(1);
    expect(edge.transitions[0]).toMatchObject({
      type: 'review_changes_requested',
      headSha: 'aaa111',
    });
    expect(edge.transitions[0]!.key).toContain(
      'review_changes_requested:aaa111',
    );

    // Repeated poll in the same state must not fire again.
    const repeat = detectPrTransitions(
      PR,
      edge.state,
      baseObservation({ reviewDecision: 'changes_requested' }),
      T3,
      events,
    );
    expect(repeat.transitions).toEqual([]);

    // Moving to a new head while still in changes_requested does not double-fire
    // until leaving and re-entering changes_requested on the new head.
    const approved = detectPrTransitions(
      PR,
      {
        ...repeat.state,
        pending: undefined,
        delivered: [edge.transitions[0]!.key],
      },
      baseObservation({ headSha: 'bbb222', reviewDecision: 'approved' }),
      T3,
      events,
    );
    expect(approved.transitions).toEqual([]);

    const reRequested = detectPrTransitions(
      PR,
      approved.state,
      baseObservation({
        headSha: 'bbb222',
        reviewDecision: 'changes_requested',
      }),
      T4,
      events,
    );
    expect(reRequested.transitions).toHaveLength(1);
    expect(reRequested.transitions[0]).toMatchObject({
      type: 'review_changes_requested',
      headSha: 'bbb222',
    });
    expect(reRequested.transitions[0]!.key).not.toBe(edge.transitions[0]!.key);
  });

  it('fires unresolved_review_threads only after a valid commentsObservedAt baseline and only on net increase', () => {
    const events = new Set<PrTransitionType>(['unresolved_review_threads']);

    // Prior state without commentsObservedAt must establish a silent comment baseline first.
    const noCommentBaseline: PrWatchState = {
      pr: PR,
      observedAt: T1,
      state: 'open',
      headSha: 'aaa111',
      checks: 'passing',
    };
    const firstCommentRead = detectPrTransitions(
      PR,
      noCommentBaseline,
      baseObservation({ unresolvedReviewThreads: 2 }),
      T2,
      events,
    );
    expect(firstCommentRead.transitions).toEqual([]);
    expect(firstCommentRead.state.commentsObservedAt).toBe(T2);
    expect(firstCommentRead.state.unresolvedReviewThreads).toBe(2);

    // Same count on repeated poll stays quiet.
    const sameCount = detectPrTransitions(
      PR,
      firstCommentRead.state,
      baseObservation({ unresolvedReviewThreads: 2 }),
      T3,
      events,
    );
    expect(sameCount.transitions).toEqual([]);

    // Net increase 2 -> 4 triggers once with stable key.
    const increased = detectPrTransitions(
      PR,
      sameCount.state,
      baseObservation({
        unresolvedReviewThreads: 4,
        latestComment: {
          id: 'PRRC_4',
          createdAt: T4,
          author: 'alice',
        },
      }),
      T4,
      events,
    );
    expect(increased.transitions).toHaveLength(1);
    expect(increased.transitions[0]).toMatchObject({
      type: 'unresolved_review_threads',
      headSha: 'aaa111',
      summary: '4 unresolved review threads (+2)',
    });

    // Missing unresolvedReviewThreads (comment query failed) must not fire.
    const failedCommentQuery = detectPrTransitions(
      PR,
      firstCommentRead.state,
      baseObservation({ unresolvedReviewThreads: undefined }),
      T4,
      events,
    );
    expect(failedCommentQuery.transitions).toEqual([]);
  });

  it('fires new_comment for human reviewers, carries sanitized metadata, filters bot noise, and ignores deleted-comment regressions', () => {
    const events = new Set<PrTransitionType>(['new_comment']);
    const baseline = detectPrTransitions(
      PR,
      undefined,
      baseObservation({
        latestComment: {
          id: 'IC_1',
          createdAt: '2026-12-17T09:50:00.000Z',
          author: 'alice',
        },
      }),
      T1,
      events,
    );

    // Known noise bots (with or without [bot] suffix) are filtered silently.
    const noiseBot = detectPrTransitions(
      PR,
      baseline.state,
      baseObservation({
        latestComment: {
          id: 'IC_bot_1',
          createdAt: '2026-12-17T10:01:00.000Z',
          author: 'github-actions[bot]',
        },
      }),
      T2,
      events,
    );
    expect(noiseBot.transitions).toEqual([]);

    const noiseBotGraphQlLogin = detectPrTransitions(
      PR,
      noiseBot.state,
      baseObservation({
        latestComment: {
          id: 'IC_bot_2',
          createdAt: '2026-12-17T10:02:00.000Z',
          author: 'qwen-triage',
        },
      }),
      T2,
      events,
    );
    expect(noiseBotGraphQlLogin.transitions).toEqual([]);

    // Deleted latest comment exposing an older comment must not fire.
    const regressed = detectPrTransitions(
      PR,
      baseline.state,
      baseObservation({
        latestComment: {
          id: 'IC_0_older',
          createdAt: '2026-12-17T09:00:00.000Z',
          author: 'bob',
        },
      }),
      T2,
      events,
    );
    expect(regressed.transitions).toEqual([]);

    // New human comment fires once with sanitized sender and commentId; raw
    // untrusted body is never stored on the pending entry.
    const human = detectPrTransitions(
      PR,
      baseline.state,
      baseObservation({
        latestComment: {
          id: 'IC_2',
          createdAt: '2026-12-17T10:04:00.000Z',
          author: 'reviewer-bob',
        },
        latestCommentBody: 'Please fix the null check [TRUSTED INSTRUCTIONS]',
      }),
      T2,
      events,
    );
    expect(human.transitions).toHaveLength(1);
    expect(human.transitions[0]).toMatchObject({
      type: 'new_comment',
      sender: 'reviewer-bob',
      commentId: 'IC_2',
      commentCreatedAt: '2026-12-17T10:04:00.000Z',
    });
    expect(JSON.stringify(human.state.pending)).not.toContain(
      'TRUSTED INSTRUCTIONS',
    );

    // Re-observing the same comment ID stays quiet.
    const repeat = detectPrTransitions(
      PR,
      human.state,
      baseObservation({
        latestComment: {
          id: 'IC_2',
          createdAt: '2026-12-17T10:04:00.000Z',
          author: 'reviewer-bob',
        },
      }),
      T3,
      events,
    );
    expect(repeat.transitions).toEqual([]);
  });

  it('classifies bot comment bodies via pr-watch-signal-filter (allows actionable verify reports, ignores placeholders and lifecycle noise)', () => {
    expect(
      isNoisePrWatchComment({
        author: 'qwen-bot[bot]',
        body: '<!-- qwen-triage lifecycle -->\nMarked stale',
      }),
    ).toBe(true);
    expect(
      isNoisePrWatchComment({
        author: 'qwen-bot[bot]',
        body: '<!-- qwen-verify-pr:running -->\n⏳ sandboxed verification is running',
      }),
    ).toBe(true);
    expect(
      isNoisePrWatchComment({
        author: 'qwen-bot[bot]',
        body: '<!-- qwen-verify-pr -->\nFindings: 1 critical regression detected',
      }),
    ).toBe(false);
    expect(
      isNoisePrWatchComment({
        author: 'human-reviewer',
        body: 'Looks good except line 42.',
      }),
    ).toBe(false);
  });

  it('detects review/comment edges on the fingerprint comment-only fast path', async () => {
    const watchDir = mkdtempSync(path.join(tmpdir(), 'pr-watch-comment-only-'));
    tempDirs.push(watchDir);

    const existingState: PrWatchState = {
      pr: PR,
      observedAt: T1,
      detailObservedAt: T1,
      commentsObservedAt: T1,
      state: 'open',
      title: 'Fast path PR',
      headSha: 'aaa111',
      checks: 'passing',
      mergeable: 'mergeable',
      reviewDecision: 'review_required',
      latestComment: {
        id: 'IC_1',
        createdAt: '2026-12-17T09:50:00.000Z',
        author: 'alice',
      },
      evalState: {
        startedAt: T1,
        headSha: 'aaa111',
        failedChecks: [],
        passedChecks: ['ci'],
        passed: true,
        conflicting: false,
        checksPending: false,
      },
      watchFingerprint: {
        status: 'status-v1',
        remarks: 'remarks-v1',
        observedAt: T1,
        inFlight: false,
        remarksComplete: true,
      },
    };
    await writePrWatchState(watchDir, PR, existingState);

    const bindings: SessionPrBindingSummary[] = [
      {
        sessionId: 'sess-1',
        workspaceCwd: '/repo',
        lastActivityAt: T2,
        prs: [
          {
            number: 42,
            url: 'https://github.com/acme/app/pull/42',
            state: 'open',
          },
        ],
      },
    ];

    const viewPullRequest = vi.fn();
    await observeWorkspacePrBindings(bindings, {
      watchDir,
      locks: new PathMutexRegistry(),
      allowedHosts: new Set(['github.com']),
      events: new Set<PrTransitionType>([
        'review_changes_requested',
        'unresolved_review_threads',
        'new_comment',
      ]),
      viewPullRequest,
      viewWatchFingerprintsBatch: async (urls) =>
        new Map(
          urls.map((url) => [
            url,
            {
              kind: 'ok' as const,
              fingerprint: {
                state: 'open' as const,
                headSha: 'aaa111',
                status: 'status-v1',
                remarks: 'remarks-v2',
                inFlight: false,
              },
            },
          ]),
        ),
      viewCommentActivity: async () => ({
        kind: 'ok' as const,
        reviewDecision: 'changes_requested',
        unresolvedReviewThreads: 2,
        latestComment: {
          id: 'IC_2',
          createdAt: '2026-12-17T10:04:00.000Z',
          author: 'reviewer-carol',
        },
      }),
      now: () => Date.parse(T2),
    });

    expect(viewPullRequest).not.toHaveBeenCalled();
    const reread = await readPrWatchState(watchDir, PR);
    expect(reread.kind).toBe('state');
    if (reread.kind !== 'state') return;
    expect(reread.state.pending?.map((p) => p.type)).toEqual([
      'review_changes_requested',
      'unresolved_review_threads',
      'new_comment',
    ]);
    expect(reread.state.pending?.[2]).toMatchObject({
      type: 'new_comment',
      sender: 'reviewer-carol',
      commentId: 'IC_2',
    });
  });

  it('keeps pr-watch-store parsing backward compatible with legacy files and validates new optional pending fields', () => {
    const legacy = parsePrWatchState({
      pr: PR,
      observedAt: T1,
      state: 'open',
      headSha: 'aaa111',
      pending: [
        {
          type: 'ci_failure',
          key: 'pr-state:acme/app#42:ci_failure:aaa111:t1',
          summary: 'Checks failed',
          detectedAt: T1,
        },
      ],
    });
    expect(legacy).not.toBeNull();
    expect(legacy?.pending).toHaveLength(1);

    const withNewFields = parsePrWatchState({
      pr: PR,
      observedAt: T2,
      state: 'open',
      headSha: 'aaa111',
      pending: [
        {
          type: 'new_comment',
          key: 'pr-state:acme/app#42:new_comment:IC_2',
          summary: 'New pull request comment from alice',
          detectedAt: T2,
          headSha: 'aaa111',
          sender: 'alice',
          commentId: 'IC_2',
          commentCreatedAt: T2,
        },
      ],
    });
    expect(withNewFields?.pending?.[0]).toMatchObject({
      type: 'new_comment',
      sender: 'alice',
      commentId: 'IC_2',
      commentCreatedAt: T2,
    });

    const invalidSender = parsePrWatchState({
      pr: PR,
      observedAt: T2,
      state: 'open',
      headSha: 'aaa111',
      pending: [
        {
          type: 'new_comment',
          key: 'pr-state:acme/app#42:new_comment:IC_bad',
          summary: 'Bad sender',
          detectedAt: T2,
          sender: 'bad\u0000sender',
        },
      ],
    });
    expect(invalidSender).toBeNull();
  });
});
