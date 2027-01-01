/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  isValidSessionPrCommentActivity,
  isValidSessionPrVerification,
  SESSION_PR_COMMENT_EXCERPT_MAX_LENGTH,
  SESSION_PR_VERIFICATION_ASSERTION_MAX,
  SESSION_PR_VERIFICATION_REASONS,
  SESSION_PR_VERIFICATION_STATUSES,
} from '@qwen-code/qwen-code-core';
import {
  MAX_SESSION_PR_COMMENT_EXCERPT_LENGTH,
  MAX_SESSION_PR_VERIFICATION_ASSERTIONS,
  isDaemonSessionPrInfo,
} from '../../src/daemon/session-pr.js';

const HEAD_A = 'a'.repeat(40);

describe('isDaemonSessionPrInfo excerpt and verification guards', () => {
  const basePr = {
    number: 20305,
    url: 'https://github.com/QwenLM/qwen-code/pull/20305',
    state: 'open' as const,
  };

  it('accepts valid latestComment.excerpt and rejects control, bidi, blank, and overlong excerpts', () => {
    const withExcerpt = (excerpt: unknown) => ({
      ...basePr,
      activity: {
        observedAt: '2026-12-13T01:00:00Z',
        commentsObservedAt: '2026-12-13T01:00:00Z',
        latestComment: {
          id: 'IC_1',
          createdAt: '2026-12-13T01:00:00Z',
          author: 'alice',
          excerpt,
        },
      },
    });

    expect(
      isDaemonSessionPrInfo(
        withExcerpt('x'.repeat(MAX_SESSION_PR_COMMENT_EXCERPT_LENGTH)),
      ),
    ).toBe(true);
    expect(
      isDaemonSessionPrInfo(
        withExcerpt('x'.repeat(MAX_SESSION_PR_COMMENT_EXCERPT_LENGTH + 1)),
      ),
    ).toBe(false);
    expect(isDaemonSessionPrInfo(withExcerpt(''))).toBe(false);
    expect(isDaemonSessionPrInfo(withExcerpt('   '))).toBe(false);
    expect(isDaemonSessionPrInfo(withExcerpt('bad\nnewline'))).toBe(false);
    expect(isDaemonSessionPrInfo(withExcerpt('bad\u202ebidi'))).toBe(false);
    expect(isDaemonSessionPrInfo(withExcerpt('bad\u200bzwsp'))).toBe(false);
    expect(isDaemonSessionPrInfo(withExcerpt('bad\u2066isolate'))).toBe(false);
    expect(isDaemonSessionPrInfo(withExcerpt(123))).toBe(false);
  });

  it('accepts valid closed-enum verification payloads and rejects malformed status, reason, sha, or assertion math', () => {
    const validVerification = {
      status: 'failed' as const,
      reason: 'flaky' as const,
      headSha: HEAD_A,
      assertionsPassed: 4,
      assertionsFailed: 1,
      assertionsTotal: 5,
      updatedAt: '2026-12-13T01:00:00Z',
      commentId: 'IC_verif',
    };
    const withVerification = (verification: unknown) => ({
      ...basePr,
      activity: {
        observedAt: '2026-12-13T01:00:00Z',
        commentsObservedAt: '2026-12-13T01:00:00Z',
        verification,
      },
    });

    expect(isDaemonSessionPrInfo(withVerification(validVerification))).toBe(
      true,
    );
    expect(
      isDaemonSessionPrInfo(
        withVerification({
          status: 'running',
          updatedAt: '2026-12-13T01:00:00Z',
        }),
      ),
    ).toBe(true);
    expect(
      isDaemonSessionPrInfo(
        withVerification({ ...validVerification, status: 'bogus' }),
      ),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo(
        withVerification({ ...validVerification, reason: 'arbitrary' }),
      ),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo(
        withVerification({ ...validVerification, headSha: 'zzzzzzz' }),
      ),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo(
        withVerification({ ...validVerification, assertionsTotal: 9 }),
      ),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo(
        withVerification({
          status: 'passed',
          assertionsPassed: 2,
          updatedAt: '2026-12-13T01:00:00Z',
        }),
      ),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo(
        withVerification({
          ...validVerification,
          assertionsPassed: -1,
          assertionsFailed: 1,
          assertionsTotal: 0,
        }),
      ),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo(
        withVerification({ ...validVerification, updatedAt: 'not-a-date' }),
      ),
    ).toBe(false);
    expect(
      isDaemonSessionPrInfo(
        withVerification({ ...validVerification, commentId: 'IC\u0007' }),
      ),
    ).toBe(false);
    expect(isDaemonSessionPrInfo(withVerification([]))).toBe(false);
  });

  it('stays in exact parity with core closed enums and caps so core payloads are never dropped by the SDK filter (R1-9)', () => {
    expect(MAX_SESSION_PR_COMMENT_EXCERPT_LENGTH).toBe(
      SESSION_PR_COMMENT_EXCERPT_MAX_LENGTH,
    );
    expect(MAX_SESSION_PR_VERIFICATION_ASSERTIONS).toBe(
      SESSION_PR_VERIFICATION_ASSERTION_MAX,
    );

    for (const status of SESSION_PR_VERIFICATION_STATUSES) {
      const verification = {
        status,
        headSha: HEAD_A,
        updatedAt: '2026-12-13T01:00:00Z',
      };
      expect(isValidSessionPrVerification(verification)).toBe(true);
      const pr = {
        ...basePr,
        activity: {
          observedAt: '2026-12-13T01:00:00Z',
          verification,
        },
      };
      expect([pr].filter(isDaemonSessionPrInfo)).toHaveLength(1);
    }

    for (const reason of SESSION_PR_VERIFICATION_REASONS) {
      const verification = {
        status: 'failed' as const,
        reason,
        headSha: HEAD_A,
        assertionsPassed: SESSION_PR_VERIFICATION_ASSERTION_MAX,
        assertionsFailed: 0,
        assertionsTotal: SESSION_PR_VERIFICATION_ASSERTION_MAX,
        updatedAt: '2026-12-13T01:00:00Z',
      };
      expect(isValidSessionPrVerification(verification)).toBe(true);
      const pr = {
        ...basePr,
        activity: {
          observedAt: '2026-12-13T01:00:00Z',
          verification,
        },
      };
      expect([pr].filter(isDaemonSessionPrInfo)).toHaveLength(1);
    }

    const overAssertionCap = {
      status: 'passed' as const,
      assertionsPassed: SESSION_PR_VERIFICATION_ASSERTION_MAX + 1,
      assertionsFailed: 0,
      assertionsTotal: SESSION_PR_VERIFICATION_ASSERTION_MAX + 1,
      updatedAt: '2026-12-13T01:00:00Z',
    };
    expect(isValidSessionPrVerification(overAssertionCap)).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...basePr,
        activity: {
          observedAt: '2026-12-13T01:00:00Z',
          verification: overAssertionCap,
        },
      }),
    ).toBe(false);

    const maxComment = {
      id: 'IC_max',
      createdAt: '2026-12-13T01:00:00Z',
      excerpt: 'a'.repeat(SESSION_PR_COMMENT_EXCERPT_MAX_LENGTH),
    };
    const overComment = {
      ...maxComment,
      excerpt: 'a'.repeat(SESSION_PR_COMMENT_EXCERPT_MAX_LENGTH + 1),
    };
    expect(isValidSessionPrCommentActivity(maxComment)).toBe(true);
    expect(isValidSessionPrCommentActivity(overComment)).toBe(false);
    expect(
      isDaemonSessionPrInfo({
        ...basePr,
        activity: {
          observedAt: '2026-12-13T01:00:00Z',
          latestComment: maxComment,
        },
      }),
    ).toBe(true);
    expect(
      isDaemonSessionPrInfo({
        ...basePr,
        activity: {
          observedAt: '2026-12-13T01:00:00Z',
          latestComment: overComment,
        },
      }),
    ).toBe(false);
  });
});
