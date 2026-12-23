/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  acknowledgePrAttention,
  derivePrAttention,
  ensurePrAttentionBaseline,
  resetPrAttentionAckForTests,
} from './prAttention';

const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);

function makePr(
  activity: NonNullable<DaemonSessionPrInfo['activity']>,
  state: DaemonSessionPrInfo['state'] = 'open',
): DaemonSessionPrInfo {
  return {
    number: 20307,
    url: 'https://github.com/QwenLM/qwen-code/pull/20307',
    state,
    activity,
  };
}

describe('derivePrAttention verification and excerpt semantics', () => {
  beforeEach(() => {
    resetPrAttentionAckForTests();
  });

  it('sets hasFailingVerification only when verification matches current headSha (case-insensitive) and status is failed', () => {
    const matchingFailed = derivePrAttention(
      's1',
      makePr({
        observedAt: '2026-12-13T01:00:00Z',
        commentsObservedAt: '2026-12-13T01:00:00Z',
        headSha: HEAD_A,
        checks: 'passing',
        mergeStateStatus: 'clean',
        reviewDecision: 'approved',
        verification: {
          status: 'failed',
          reason: 'flaky',
          headSha: HEAD_A.toUpperCase(),
          assertionsPassed: 4,
          assertionsFailed: 1,
          assertionsTotal: 5,
          updatedAt: '2026-12-13T01:00:00Z',
        },
      }),
    );
    expect(matchingFailed.verificationMatchesHead).toBe(true);
    expect(matchingFailed.hasFailingVerification).toBe(true);
    // Advisory: failing sandboxed verification must NOT alter isMergeReady.
    expect(matchingFailed.isMergeReady).toBe(true);

    const staleFailed = derivePrAttention(
      's1',
      makePr({
        observedAt: '2026-12-13T01:00:00Z',
        commentsObservedAt: '2026-12-13T01:00:00Z',
        headSha: HEAD_B,
        checks: 'passing',
        verification: {
          status: 'failed',
          reason: 'blocked',
          headSha: HEAD_A,
          updatedAt: '2026-12-13T01:00:00Z',
        },
      }),
    );
    expect(staleFailed.verificationMatchesHead).toBe(false);
    expect(staleFailed.hasFailingVerification).toBe(false);
    expect(staleFailed.verification?.headSha).toBe(HEAD_A);

    // The wire contract permits 7-64 hex chars: a short sha that prefixes the
    // current head is the same commit, not a previous one.
    const shortShaFailed = derivePrAttention(
      's1',
      makePr({
        observedAt: '2026-12-13T01:00:00Z',
        commentsObservedAt: '2026-12-13T01:00:00Z',
        headSha: HEAD_A,
        checks: 'passing',
        verification: {
          status: 'failed',
          reason: 'blocked',
          headSha: HEAD_A.slice(0, 7).toUpperCase(),
          updatedAt: '2026-12-13T01:00:00Z',
        },
      }),
    );
    expect(shortShaFailed.verificationMatchesHead).toBe(true);
    expect(shortShaFailed.hasFailingVerification).toBe(true);

    // Mirrored direction: the ACTIVITY head is the 7-char prefix and the
    // verification head is full-length, so this pins
    // verificationHead.startsWith(activityHead) rather than the reverse
    // disjunct the case above exercises.
    const shortActivityHeadFailed = derivePrAttention(
      's1',
      makePr({
        observedAt: '2026-12-13T01:00:00Z',
        commentsObservedAt: '2026-12-13T01:00:00Z',
        headSha: HEAD_A.slice(0, 7),
        checks: 'passing',
        verification: {
          status: 'failed',
          reason: 'blocked',
          headSha: HEAD_A,
          updatedAt: '2026-12-13T01:00:00Z',
        },
      }),
    );
    expect(shortActivityHeadFailed.verificationMatchesHead).toBe(true);
    expect(shortActivityHeadFailed.hasFailingVerification).toBe(true);

    const unattributedFailed = derivePrAttention(
      's1',
      makePr({
        observedAt: '2026-12-13T01:00:00Z',
        commentsObservedAt: '2026-12-13T01:00:00Z',
        headSha: HEAD_A,
        verification: {
          status: 'failed',
          reason: 'findings',
          updatedAt: '2026-12-13T01:00:00Z',
        },
      }),
    );
    expect(unattributedFailed.verificationMatchesHead).toBe(false);
    expect(unattributedFailed.hasFailingVerification).toBe(false);

    const matchingPassed = derivePrAttention(
      's1',
      makePr({
        observedAt: '2026-12-13T01:00:00Z',
        commentsObservedAt: '2026-12-13T01:00:00Z',
        headSha: HEAD_A,
        verification: {
          status: 'passed',
          reason: 'merge_ready',
          headSha: HEAD_A,
          updatedAt: '2026-12-13T01:00:00Z',
        },
      }),
    );
    expect(matchingPassed.verificationMatchesHead).toBe(true);
    expect(matchingPassed.hasFailingVerification).toBe(false);
  });

  it('clears hasNewComment on acknowledgement while retaining latestComment and its excerpt', () => {
    const initial = makePr({
      observedAt: '2026-12-13T01:00:00Z',
      commentsObservedAt: '2026-12-13T01:00:00Z',
      headSha: HEAD_A,
      latestComment: {
        id: 'IC_1',
        createdAt: '2026-12-13T00:55:00Z',
        author: 'alice',
        excerpt: 'Initial review comment',
      },
    });
    ensurePrAttentionBaseline('s1', initial);
    const baselined = derivePrAttention('s1', initial);
    expect(baselined.hasNewComment).toBe(false);
    expect(baselined.latestComment?.excerpt).toBe('Initial review comment');

    const withNew = makePr({
      observedAt: '2026-12-13T01:05:00Z',
      commentsObservedAt: '2026-12-13T01:05:00Z',
      headSha: HEAD_A,
      latestComment: {
        id: 'IC_2',
        createdAt: '2026-12-13T01:04:00Z',
        author: 'bob',
        excerpt: 'Please add a regression test for stale heads.',
      },
    });
    const unread = derivePrAttention('s1', withNew);
    expect(unread.hasNewComment).toBe(true);
    expect(unread.latestComment?.excerpt).toBe(
      'Please add a regression test for stale heads.',
    );

    acknowledgePrAttention('s1', withNew);
    const acked = derivePrAttention('s1', withNew);
    expect(acked.hasNewComment).toBe(false);
    expect(acked.latestComment?.excerpt).toBe(
      'Please add a regression test for stale heads.',
    );
  });
});
