/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import {
  acknowledgePrAttention,
  canonicalPrAckKey,
  derivePrAttention,
  ensurePrAttentionBaseline,
  resetPrAttentionAckForTests,
} from './prAttention';

function pr(overrides: Partial<DaemonSessionPrInfo> = {}): DaemonSessionPrInfo {
  return {
    number: 17417,
    url: 'https://github.com/QwenLM/qwen-code/pull/17417',
    state: 'open',
    ...overrides,
  };
}

describe('prAttention', () => {
  beforeEach(() => {
    resetPrAttentionAckForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetPrAttentionAckForTests();
  });

  it('silently establishes a baseline on first sight while surfacing absolute states', () => {
    const initial = pr({
      activity: {
        observedAt: '2026-12-01T10:00:00Z',
        headSha: 'a'.repeat(40),
        mergeable: 'conflicting',
        checks: 'failing',
        failingChecks: ['CI / unit'],
        reviewDecision: 'changes_requested',
        latestComment: {
          id: 'IC_1',
          createdAt: '2026-12-01T09:00:00Z',
          author: 'reviewer',
        },
      },
    });
    ensurePrAttentionBaseline('s1', initial);
    const state = derivePrAttention('s1', initial);
    expect(state.hasConflict).toBe(true);
    expect(state.hasFailingCi).toBe(true);
    expect(state.failingChecksCount).toBe(1);
    expect(state.reviewDecision).toBe('changes_requested');
    expect(state.hasNewComment).toBe(false);
    expect(state.hasRemoteUpdate).toBe(false);
  });

  it('detects remote head changes and newer comments, acknowledges them, and ignores older comments after deletion', () => {
    const base = pr({
      activity: {
        observedAt: '2026-12-01T10:00:00Z',
        headSha: 'a'.repeat(40),
        mergeable: 'mergeable',
        checks: 'passing',
        reviewDecision: 'approved',
        latestComment: {
          id: 'IC_1',
          createdAt: '2026-12-01T09:00:00Z',
          author: 'alice',
        },
      },
    });
    ensurePrAttentionBaseline('s1', base);

    const updated = pr({
      activity: {
        observedAt: '2026-12-01T10:05:00Z',
        headSha: 'b'.repeat(40),
        mergeable: 'mergeable',
        checks: 'passing',
        reviewDecision: 'approved',
        latestComment: {
          id: 'PRRC_2',
          createdAt: '2026-12-01T10:04:00Z',
          author: 'bob',
        },
      },
    });
    const beforeAck = derivePrAttention('s1', updated);
    expect(beforeAck.hasRemoteUpdate).toBe(true);
    expect(beforeAck.hasNewComment).toBe(true);
    expect(beforeAck.reviewDecision).toBe('approved');

    acknowledgePrAttention('s1', updated);
    const afterAck = derivePrAttention('s1', updated);
    expect(afterAck.hasRemoteUpdate).toBe(false);
    expect(afterAck.hasNewComment).toBe(false);

    // Deleting the newer comment exposes an earlier item; the baseline does not move backwards.
    const afterDelete = pr({
      activity: {
        ...updated.activity!,
        latestComment: {
          id: 'IC_1',
          createdAt: '2026-12-01T09:00:00Z',
          author: 'alice',
        },
      },
    });
    expect(derivePrAttention('s1', afterDelete).hasNewComment).toBe(false);
  });

  it('populates a missing headSha baseline silently before detecting later changes', () => {
    const partial = pr({
      activity: {
        observedAt: '2026-12-01T10:00:00Z',
        checks: 'passing',
      },
    });
    ensurePrAttentionBaseline('s1', partial);

    const firstHead = pr({
      activity: {
        observedAt: '2026-12-01T10:05:00Z',
        headSha: 'a'.repeat(40),
        checks: 'passing',
      },
    });
    ensurePrAttentionBaseline('s1', firstHead);
    expect(derivePrAttention('s1', firstHead).hasRemoteUpdate).toBe(false);

    const nextHead = pr({
      activity: {
        observedAt: '2026-12-01T10:10:00Z',
        headSha: 'b'.repeat(40),
        checks: 'passing',
      },
    });
    expect(derivePrAttention('s1', nextHead).hasRemoteUpdate).toBe(true);
  });

  it('falls back to in-memory storage when setItem throws QuotaExceededError while getItem returns null', () => {
    const fakeStorage = {
      getItem: vi.fn(() => null),
      setItem: vi.fn(() => {
        throw new Error('QuotaExceededError');
      }),
      removeItem: vi.fn(),
    };
    vi.stubGlobal('localStorage', fakeStorage);
    try {
      const base = pr({
        activity: {
          observedAt: '2026-12-01T10:00:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
        },
      });
      ensurePrAttentionBaseline('s1', base);

      const updated = pr({
        activity: {
          observedAt: '2026-12-01T10:05:00Z',
          headSha: 'b'.repeat(40),
          checks: 'passing',
          latestComment: {
            id: 'IC_9',
            createdAt: '2026-12-01T10:04:00Z',
            author: 'octocat',
          },
        },
      });
      expect(derivePrAttention('s1', updated).hasRemoteUpdate).toBe(true);
      expect(derivePrAttention('s1', updated).hasNewComment).toBe(true);

      acknowledgePrAttention('s1', updated);
      expect(derivePrAttention('s1', updated).hasRemoteUpdate).toBe(false);
      expect(derivePrAttention('s1', updated).hasNewComment).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('normalizes PR subpaths and prefers failingChecksTotal over capped names', () => {
    expect(
      canonicalPrAckKey('s1', 'https://www.github.com/O/R/pull/42/files?w=1'),
    ).toBe(canonicalPrAckKey('s1', 'https://github.com/o/r/pull/42'));
    expect(canonicalPrAckKey('s1', 'https://github.com/o/r/pull/42.diff')).toBe(
      canonicalPrAckKey('s1', 'https://github.com/o/r/pull/42'),
    );

    const state = derivePrAttention(
      's1',
      pr({
        activity: {
          observedAt: '2026-12-01T10:00:00Z',
          checks: 'failing',
          failingChecks: ['c1', 'c2', 'c3', 'c4', 'c5'],
          failingChecksTotal: 8,
        },
      }),
    );
    expect(state.failingChecksCount).toBe(8);
  });

  it('suppresses attention on merged and closed PRs', () => {
    const merged = pr({
      state: 'merged',
      activity: {
        observedAt: '2026-12-01T10:00:00Z',
        mergeable: 'conflicting',
        checks: 'failing',
        reviewDecision: 'changes_requested',
      },
    });
    expect(derivePrAttention('s1', merged)).toEqual({
      hasConflict: false,
      hasFailingCi: false,
      failingChecksCount: 0,
      failingChecks: [],
      hasNewComment: false,
      hasRemoteUpdate: false,
    });
  });
});
