/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonSessionPrVerification,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { describe, expect, it } from 'vitest';
import { mergeSessionSummary } from './use-session-pr-header-sync';

const HEAD_A = 'a'.repeat(40);
const VERIFICATION: DaemonSessionPrVerification = {
  status: 'failed',
  reason: 'flaky',
  headSha: HEAD_A,
  assertionsPassed: 4,
  assertionsFailed: 1,
  assertionsTotal: 5,
  updatedAt: '2026-12-13T06:30:00.000Z',
  commentId: 'IC_verif',
};

function makeSummary(
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: 's-verif',
    workspaceCwd: '/repo/demo',
    displayName: 'Verification merge',
    updatedAt: '2026-12-13T06:00:00.000Z',
    clientCount: 1,
    ...overrides,
  };
}

describe('mergeSessionSummary verification and excerpt synchronization', () => {
  it('carries verification and latestComment.excerpt forward when the other source has a newer commentsObservedAt', () => {
    const prev = makeSummary({
      prs: [
        {
          number: 20306,
          url: 'https://github.com/QwenLM/qwen-code/pull/20306',
          state: 'open',
          activity: {
            observedAt: '2026-12-13T06:40:00.000Z',
            commentsObservedAt: '2026-12-13T06:10:00.000Z',
            headSha: HEAD_A,
            checks: 'passing',
          },
        },
      ],
    });
    const next = makeSummary({
      prs: [
        {
          number: 20306,
          url: 'https://github.com/QwenLM/qwen-code/pull/20306',
          state: 'open',
          activity: {
            observedAt: '2026-12-13T06:35:00.000Z',
            commentsObservedAt: '2026-12-13T06:30:00.000Z',
            headSha: HEAD_A,
            checks: 'passing',
            latestComment: {
              id: 'IC_verif',
              createdAt: '2026-12-13T06:29:00.000Z',
              author: 'qwen-code-review-bot',
              excerpt: 'Sandboxed verification: not passed — flaky tests',
            },
            verification: VERIFICATION,
          },
        },
      ],
    });

    const merged = mergeSessionSummary(prev, next, 'status');
    expect(merged.prs?.[0]?.activity?.commentsObservedAt).toBe(
      '2026-12-13T06:30:00.000Z',
    );
    expect(merged.prs?.[0]?.activity?.verification).toEqual(VERIFICATION);
    expect(merged.prs?.[0]?.activity?.latestComment?.excerpt).toBe(
      'Sandboxed verification: not passed — flaky tests',
    );
  });

  it('clears stale verification when the source with a newer commentsObservedAt omits verification', () => {
    const prev = makeSummary({
      prs: [
        {
          number: 20306,
          url: 'https://github.com/QwenLM/qwen-code/pull/20306',
          state: 'open',
          activity: {
            observedAt: '2026-12-13T06:50:00.000Z',
            commentsObservedAt: '2026-12-13T06:10:00.000Z',
            headSha: HEAD_A,
            verification: VERIFICATION,
          },
        },
      ],
    });
    const next = makeSummary({
      prs: [
        {
          number: 20306,
          url: 'https://github.com/QwenLM/qwen-code/pull/20306',
          state: 'open',
          activity: {
            observedAt: '2026-12-13T06:45:00.000Z',
            commentsObservedAt: '2026-12-13T06:40:00.000Z',
            headSha: HEAD_A,
          },
        },
      ],
    });

    const merged = mergeSessionSummary(prev, next, 'status');
    expect(merged.prs?.[0]?.activity?.commentsObservedAt).toBe(
      '2026-12-13T06:40:00.000Z',
    );
    expect(merged.prs?.[0]?.activity?.verification).toBeUndefined();
  });

  it('keeps newer base verification when the other source carries an older commentsObservedAt', () => {
    const prev = makeSummary({
      prs: [
        {
          number: 20306,
          url: 'https://github.com/QwenLM/qwen-code/pull/20306',
          state: 'open',
          activity: {
            observedAt: '2026-12-13T06:50:00.000Z',
            commentsObservedAt: '2026-12-13T06:40:00.000Z',
            headSha: HEAD_A,
            verification: VERIFICATION,
          },
        },
      ],
    });
    const next = makeSummary({
      prs: [
        {
          number: 20306,
          url: 'https://github.com/QwenLM/qwen-code/pull/20306',
          state: 'open',
          activity: {
            observedAt: '2026-12-13T06:45:00.000Z',
            commentsObservedAt: '2026-12-13T06:10:00.000Z',
            headSha: HEAD_A,
          },
        },
      ],
    });

    const merged = mergeSessionSummary(prev, next, 'status');
    expect(merged.prs?.[0]?.activity?.verification).toEqual(VERIFICATION);
  });
});
