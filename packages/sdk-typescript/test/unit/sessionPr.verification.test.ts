/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  MAX_SESSION_PR_COMMENT_EXCERPT_LENGTH,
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
});
