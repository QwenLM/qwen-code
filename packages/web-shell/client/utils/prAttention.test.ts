// @vitest-environment jsdom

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
          commentsObservedAt: '2026-12-01T10:00:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
        },
      });
      ensurePrAttentionBaseline('s1', base);

      const updated = pr({
        activity: {
          observedAt: '2026-12-01T10:05:00Z',
          commentsObservedAt: '2026-12-01T10:05:00Z',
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

      // Invalidate the warm cache via a storage event to prove the fallback
      // survives via the `storageBroken` latch rather than the warm cache (R3-5 & R3-6).
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'qwen.webShell.prAttentionAck.v1',
        }),
      );
      expect(derivePrAttention('s1', updated).hasRemoteUpdate).toBe(false);
      expect(derivePrAttention('s1', updated).hasNewComment).toBe(false);
      // Contrastive check: a snapshot observed AFTER the acknowledgement with
      // a different head. Only a surviving in-memory ack yields
      // `hasRemoteUpdate === true`; a lost ack derives `false` here (R3-5).
      // It must be newer than the ack, because an older snapshot is now
      // deliberately silent (the ack cannot move backwards).
      const laterHead = pr({
        activity: {
          observedAt: '2026-12-01T10:09:00Z',
          commentsObservedAt: '2026-12-01T10:09:00Z',
          headSha: 'c'.repeat(40),
          checks: 'passing',
        },
      });
      expect(derivePrAttention('s1', laterHead).hasRemoteUpdate).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('back-fills pre-existing comments silently after an initial comment-read failure while alerting on genuinely newer comments (R1-6 & R1-16)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
    try {
      const initialFailedComments = pr({
        activity: {
          observedAt: '2026-12-01T10:00:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
        },
      });
      ensurePrAttentionBaseline('s1', initialFailedComments);
      expect(derivePrAttention('s1', initialFailedComments).commentsStale).toBe(
        true,
      );

      // Recovery returns an older comment from last week -> must NOT alert.
      const recoveredBacklog = pr({
        activity: {
          observedAt: '2026-12-01T10:05:00Z',
          commentsObservedAt: '2026-12-01T10:05:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
          latestComment: {
            id: 'IC_old',
            createdAt: '2026-11-25T08:00:00Z',
            author: 'alice',
          },
        },
      });
      expect(derivePrAttention('s1', recoveredBacklog).hasNewComment).toBe(
        false,
      );
      expect(derivePrAttention('s1', recoveredBacklog).commentsStale).toBe(
        false,
      );
      ensurePrAttentionBaseline('s1', recoveredBacklog);
      expect(derivePrAttention('s1', recoveredBacklog).hasNewComment).toBe(
        false,
      );

      // A genuinely newer comment after the first view MUST alert.
      const genuinelyNew = pr({
        activity: {
          observedAt: '2026-12-01T10:10:00Z',
          commentsObservedAt: '2026-12-01T10:10:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
          latestComment: {
            id: 'IC_new',
            createdAt: '2026-12-01T10:09:00Z',
            author: 'bob',
          },
        },
      });
      expect(derivePrAttention('s1', genuinelyNew).hasNewComment).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caches parsed localStorage across renders of the same ack version (R1-15)', () => {
    const backing = new Map<string, string>();
    const fakeStorage = {
      getItem: vi.fn((k: string) => backing.get(k) ?? null),
      setItem: vi.fn((k: string, v: string) => {
        backing.set(k, v);
      }),
      removeItem: vi.fn((k: string) => {
        backing.delete(k);
      }),
    };
    vi.stubGlobal('localStorage', fakeStorage);
    try {
      resetPrAttentionAckForTests();
      fakeStorage.getItem.mockClear();
      const base = pr({
        activity: {
          observedAt: '2026-12-01T10:00:00Z',
          commentsObservedAt: '2026-12-01T10:00:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
        },
      });
      ensurePrAttentionBaseline('s1', base);
      const updated = pr({
        activity: {
          observedAt: '2026-12-01T10:05:00Z',
          commentsObservedAt: '2026-12-01T10:05:00Z',
          headSha: 'b'.repeat(40),
          checks: 'passing',
        },
      });
      fakeStorage.getItem.mockClear();
      for (let i = 0; i < 50; i++) {
        expect(derivePrAttention('s1', updated).hasRemoteUpdate).toBe(true);
      }
      expect(fakeStorage.getItem).toHaveBeenCalledTimes(0);

      acknowledgePrAttention('s1', updated);
      // flushStoreSync performs at most one read-merge before writing;
      // subsequent derivePrAttention reads hit the warm in-memory cache with 0 reads.
      expect(fakeStorage.getItem).toHaveBeenCalledTimes(1);
      fakeStorage.getItem.mockClear();
      for (let i = 0; i < 20; i++) {
        expect(derivePrAttention('s1', updated).hasRemoteUpdate).toBe(false);
      }
      expect(fakeStorage.getItem).toHaveBeenCalledTimes(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('treats a stale commentsObservedAt snapshot as unbaselined so pre-view backlog is absorbed silently on recovery (R2-15)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
    try {
      // First sight at 12:00 with stale commentsObservedAt (10:00 < 12:00) and old comment A@09:00.
      const staleFirst = pr({
        activity: {
          observedAt: '2026-12-01T12:00:00Z',
          commentsObservedAt: '2026-12-01T10:00:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
          latestComment: {
            id: 'IC_A',
            createdAt: '2026-12-01T09:00:00Z',
            author: 'alice',
          },
        },
      });
      ensurePrAttentionBaseline('s1', staleFirst);

      // Recovery brings comment B created at 11:30 (BEFORE the page opened at 12:00).
      const recoveredPreView = pr({
        activity: {
          observedAt: '2026-12-01T12:05:00Z',
          commentsObservedAt: '2026-12-01T12:05:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
          latestComment: {
            id: 'IC_B',
            createdAt: '2026-12-01T11:30:00Z',
            author: 'bob',
          },
        },
      });
      expect(derivePrAttention('s1', recoveredPreView).hasNewComment).toBe(
        false,
      );
      ensurePrAttentionBaseline('s1', recoveredPreView);
      expect(derivePrAttention('s1', recoveredPreView).hasNewComment).toBe(
        false,
      );

      // While commentBaselined is still false, clicking to acknowledge a new
      // post-view comment must still clear the indicator (R3-1).
      const staleWithNew = pr({
        activity: {
          observedAt: '2026-12-01T12:02:00Z',
          commentsObservedAt: '2026-12-01T10:00:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
          latestComment: {
            id: 'IC_after_view',
            createdAt: '2026-12-01T12:01:00Z',
            author: 'carol',
          },
        },
      });
      ensurePrAttentionBaseline('s2', staleFirst);
      expect(derivePrAttention('s2', staleWithNew).hasNewComment).toBe(true);
      acknowledgePrAttention('s2', staleWithNew);
      expect(derivePrAttention('s2', staleWithNew).hasNewComment).toBe(false);

      // If the acknowledged post-view comment is later deleted and recovery
      // exposes an older pre-view comment, baselining must not regress the
      // higher watermark (otherwise an intermediate comment at 12:00:30 would
      // falsely re-alert).
      const recoveredAfterDelete = pr({
        activity: {
          observedAt: '2026-12-01T12:05:00Z',
          commentsObservedAt: '2026-12-01T12:05:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
          latestComment: {
            id: 'IC_older_backlog',
            createdAt: '2026-12-01T11:30:00Z',
            author: 'bob',
          },
        },
      });
      ensurePrAttentionBaseline('s2', recoveredAfterDelete);
      const intermediateAfterBaseline = pr({
        activity: {
          observedAt: '2026-12-01T12:06:00Z',
          commentsObservedAt: '2026-12-01T12:06:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
          latestComment: {
            id: 'IC_mid',
            createdAt: '2026-12-01T12:00:30Z',
            author: 'dave',
          },
        },
      });
      expect(
        derivePrAttention('s2', intermediateAfterBaseline).hasNewComment,
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces multiple baseline writes into one microtask localStorage flush and keeps firstSightAt immutable', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
    const backing = new Map<string, string>();
    const fakeStorage = {
      getItem: vi.fn((k: string) => backing.get(k) ?? null),
      setItem: vi.fn((k: string, v: string) => {
        backing.set(k, v);
      }),
      removeItem: vi.fn((k: string) => {
        backing.delete(k);
      }),
    };
    vi.stubGlobal('localStorage', fakeStorage);
    try {
      resetPrAttentionAckForTests();
      fakeStorage.setItem.mockClear();
      for (let i = 1; i <= 20; i++) {
        ensurePrAttentionBaseline(
          `s-${i}`,
          pr({
            number: i,
            url: `https://github.com/QwenLM/qwen-code/pull/${i}`,
            activity: {
              observedAt: '2026-12-01T10:00:00Z',
              commentsObservedAt: '2026-12-01T10:00:00Z',
              headSha: 'a'.repeat(40),
              checks: 'passing',
            },
          }),
        );
      }
      expect(fakeStorage.setItem).toHaveBeenCalledTimes(0);
      await Promise.resolve();
      expect(fakeStorage.setItem).toHaveBeenCalledTimes(1);
      const flushedPayload = JSON.parse(
        backing.get('qwen.webShell.prAttentionAck.v1') ?? '{}',
      );
      expect(Object.keys(flushedPayload)).toHaveLength(20);
      expect(
        flushedPayload[
          canonicalPrAckKey('s-1', 'https://github.com/QwenLM/qwen-code/pull/1')
        ]?.headSha,
      ).toBe('a'.repeat(40));
      expect(
        flushedPayload[
          canonicalPrAckKey(
            's-20',
            'https://github.com/QwenLM/qwen-code/pull/20',
          )
        ]?.headSha,
      ).toBe('a'.repeat(40));

      // Separate firstSightAt from updatedAt: back-filling headSha (and explicit
      // head-only clicks via acknowledgePrAttention, C1) at 10:05 must not
      // advance firstSightAt and absorb a 10:03 comment.
      const noHeadNoComments = pr({
        number: 999,
        url: 'https://github.com/QwenLM/qwen-code/pull/999',
        activity: { observedAt: '2026-12-01T10:00:00Z', checks: 'passing' },
      });
      ensurePrAttentionBaseline('s-cutoff', noHeadNoComments);
      ensurePrAttentionBaseline('s-cutoff-ack', noHeadNoComments);

      vi.setSystemTime(new Date('2026-12-01T10:05:00Z'));
      const headOnlyAt1005 = pr({
        number: 999,
        url: 'https://github.com/QwenLM/qwen-code/pull/999',
        activity: {
          observedAt: '2026-12-01T10:05:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
        },
      });
      ensurePrAttentionBaseline('s-cutoff', headOnlyAt1005);
      acknowledgePrAttention('s-cutoff-ack', headOnlyAt1005);

      vi.setSystemTime(new Date('2026-12-01T10:06:00Z'));
      const postFirstSightComment = pr({
        number: 999,
        url: 'https://github.com/QwenLM/qwen-code/pull/999',
        activity: {
          observedAt: '2026-12-01T10:06:00Z',
          commentsObservedAt: '2026-12-01T10:06:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
          latestComment: {
            id: 'IC_after_first_sight',
            createdAt: '2026-12-01T10:03:00Z',
            author: 'carol',
          },
        },
      });
      expect(
        derivePrAttention('s-cutoff-ack', postFirstSightComment).hasNewComment,
      ).toBe(true);
      expect(
        derivePrAttention('s-cutoff', postFirstSightComment).hasNewComment,
      ).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('evicts the oldest entries once the 500-entry cap is exceeded', () => {
    vi.useFakeTimers();
    try {
      const baseTime = Date.parse('2026-12-01T00:00:00Z');
      for (let i = 1; i <= 501; i++) {
        vi.setSystemTime(baseTime + i * 1000);
        acknowledgePrAttention(
          `s-${i}`,
          pr({
            number: i,
            url: `https://github.com/QwenLM/qwen-code/pull/${i}`,
            activity: {
              observedAt: '2026-12-01T00:00:00Z',
              commentsObservedAt: '2026-12-01T00:00:00Z',
              headSha: 'a'.repeat(40),
              checks: 'passing',
            },
          }),
        );
      }
      // Oldest entry (s-1) was evicted so a changed head does not compare against an old ack (no ack -> false),
      // while s-2 and s-501 retained their baselines and detect a remote head change.
      const checkChanged = (i: number) =>
        derivePrAttention(
          `s-${i}`,
          pr({
            number: i,
            url: `https://github.com/QwenLM/qwen-code/pull/${i}`,
            activity: {
              observedAt: '2026-12-01T01:00:00Z',
              commentsObservedAt: '2026-12-01T01:00:00Z',
              headSha: 'b'.repeat(40),
              checks: 'passing',
            },
          }),
        ).hasRemoteUpdate;
      expect(checkChanged(1)).toBe(false);
      expect(checkChanged(2)).toBe(true);
      expect(checkChanged(501)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('normalizes PR subpaths and prefers failingChecksTotal over capped names', () => {
    const keyBase = canonicalPrAckKey('s1', 'https://github.com/o/r/pull/42');
    expect(
      canonicalPrAckKey('s1', 'https://www.github.com/O/R/pull/42/files?w=1'),
    ).toBe(keyBase);
    expect(canonicalPrAckKey('s1', 'https://github.com/o/r/pull/42.diff')).toBe(
      keyBase,
    );
    // Distinct sessions, PR numbers, and hosts never collide.
    expect(canonicalPrAckKey('s2', 'https://github.com/o/r/pull/42')).not.toBe(
      keyBase,
    );
    expect(canonicalPrAckKey('s1', 'https://github.com/o/r/pull/43')).not.toBe(
      keyBase,
    );
    expect(
      canonicalPrAckKey('s1', 'https://ghe.example.com/o/r/pull/42'),
    ).not.toBe(keyBase);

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

  it.each(['merged', 'closed'] as const)(
    'suppresses attention on %s PRs (R1-10)',
    (terminalState) => {
      const terminal = pr({
        state: terminalState,
        activity: {
          observedAt: '2026-12-01T10:00:00Z',
          commentsObservedAt: '2026-12-01T10:00:00Z',
          isDraft: true,
          mergeable: 'conflicting',
          mergeStateStatus: 'clean',
          checks: 'failing',
          reviewDecision: 'changes_requested',
          pendingChecks: ['CI / e2e'],
          pendingChecksTotal: 3,
          unresolvedReviewThreads: 4,
          unresolvedReviewThreadsTruncated: true,
        },
      });
      expect(derivePrAttention('s1', terminal)).toEqual({
        isDraft: false,
        hasConflict: false,
        hasFailingCi: false,
        hasPendingCi: false,
        failingChecksCount: 0,
        failingChecks: [],
        pendingChecksCount: 0,
        pendingChecks: [],
        isMergeReady: false,
        isBehind: false,
        isMergeBlocked: false,
        unresolvedReviewThreadsCount: 0,
        unresolvedReviewThreadsTruncated: false,
        unresolvedReviewThreadAuthorsCount: 0,
        unresolvedReviewThreadAuthors: [],
        approvedByCount: 0,
        approvedBy: [],
        changesRequestedByCount: 0,
        changesRequestedBy: [],
        hasNewComment: false,
        verificationMatchesHead: false,
        hasFailingVerification: false,
        hasRemoteUpdate: false,
        commentsStale: false,
      });
    },
  );

  it('invalidates the warm cache on cross-tab storage events (R3-12)', async () => {
    const backing = new Map<string, string>();
    const fakeStorage = {
      getItem: vi.fn((k: string) => backing.get(k) ?? null),
      setItem: vi.fn((k: string, v: string) => {
        backing.set(k, v);
      }),
      removeItem: vi.fn((k: string) => {
        backing.delete(k);
      }),
    };
    vi.stubGlobal('localStorage', fakeStorage);
    try {
      resetPrAttentionAckForTests();
      const base = pr({
        activity: {
          observedAt: '2026-12-01T10:00:00Z',
          commentsObservedAt: '2026-12-01T10:00:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
        },
      });
      ensurePrAttentionBaseline('s1', base);
      await Promise.resolve();

      const updated = pr({
        activity: {
          observedAt: '2026-12-01T10:05:00Z',
          commentsObservedAt: '2026-12-01T10:05:00Z',
          headSha: 'b'.repeat(40),
          checks: 'passing',
        },
      });
      expect(derivePrAttention('s1', updated).hasRemoteUpdate).toBe(true);

      // Simulate another tab acknowledging the updated headSha in localStorage.
      const key = canonicalPrAckKey('s1', updated.url)!;
      const store = JSON.parse(
        backing.get('qwen.webShell.prAttentionAck.v1') ?? '{}',
      );
      store[key] = { ...store[key], headSha: 'b'.repeat(40) };
      backing.set('qwen.webShell.prAttentionAck.v1', JSON.stringify(store));
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'qwen.webShell.prAttentionAck.v1',
        }),
      );

      expect(derivePrAttention('s1', updated).hasRemoteUpdate).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('breaks equal-second latestComment ties by comment id comparison (R3-13)', () => {
    const base = pr({
      activity: {
        observedAt: '2026-12-01T10:00:00Z',
        commentsObservedAt: '2026-12-01T10:00:00Z',
        headSha: 'a'.repeat(40),
        checks: 'passing',
        latestComment: {
          id: 'IC_b',
          createdAt: '2026-12-01T10:00:00Z',
          author: 'alice',
        },
      },
    });
    ensurePrAttentionBaseline('s1', base);

    const sameSecondHigherId = pr({
      activity: {
        observedAt: '2026-12-01T10:00:01Z',
        commentsObservedAt: '2026-12-01T10:00:01Z',
        headSha: 'a'.repeat(40),
        checks: 'passing',
        latestComment: {
          id: 'IC_c',
          createdAt: '2026-12-01T10:00:00Z',
          author: 'bob',
        },
      },
    });
    const sameSecondLowerId = pr({
      activity: {
        observedAt: '2026-12-01T10:00:01Z',
        commentsObservedAt: '2026-12-01T10:00:01Z',
        headSha: 'a'.repeat(40),
        checks: 'passing',
        latestComment: {
          id: 'IC_a',
          createdAt: '2026-12-01T10:00:00Z',
          author: 'carol',
        },
      },
    });

    expect(derivePrAttention('s1', sameSecondHigherId).hasNewComment).toBe(
      true,
    );
    expect(derivePrAttention('s1', sameSecondLowerId).hasNewComment).toBe(
      false,
    );
    expect(derivePrAttention('s1', base).hasNewComment).toBe(false);
  });

  it('keeps pre-view comments silent when a recovered post-view comment is later deleted (R4-7)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
    try {
      const firstSightFailedComments = pr({
        activity: {
          observedAt: '2026-12-01T12:00:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
        },
      });
      ensurePrAttentionBaseline('s1', firstSightFailedComments);
      expect(
        derivePrAttention('s1', firstSightFailedComments).hasNewComment,
      ).toBe(false);

      // Recovery exposes post-view comment D (12:01): alerts and must NOT mark
      // commentBaselined=true without recording a watermark.
      const recoveredWithNewD = pr({
        activity: {
          observedAt: '2026-12-01T12:05:00Z',
          commentsObservedAt: '2026-12-01T12:05:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
          latestComment: {
            id: 'IC_post_view_D',
            createdAt: '2026-12-01T12:01:00Z',
            author: 'reviewer',
          },
        },
      });
      expect(derivePrAttention('s1', recoveredWithNewD).hasNewComment).toBe(
        true,
      );
      ensurePrAttentionBaseline('s1', recoveredWithNewD);

      // D is deleted and the next read exposes pre-view comment C (11:00):
      // must remain silent rather than alerting on pre-view backlog.
      const afterDDeletedPreViewC = pr({
        activity: {
          observedAt: '2026-12-01T12:10:00Z',
          commentsObservedAt: '2026-12-01T12:10:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
          latestComment: {
            id: 'IC_pre_view_C',
            createdAt: '2026-12-01T11:00:00Z',
            author: 'alice',
          },
        },
      });
      expect(derivePrAttention('s1', afterDDeletedPreViewC).hasNewComment).toBe(
        false,
      );
      ensurePrAttentionBaseline('s1', afterDDeletedPreViewC);
      expect(derivePrAttention('s1', afterDDeletedPreViewC).hasNewComment).toBe(
        false,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('round-trips commentBaselined and firstSightAt through flushStoreSync on a cold read (R4-6)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
    const backing = new Map<string, string>();
    const fakeStorage = {
      getItem: vi.fn((k: string) => backing.get(k) ?? null),
      setItem: vi.fn((k: string, v: string) => {
        backing.set(k, v);
      }),
      removeItem: vi.fn((k: string) => {
        backing.delete(k);
      }),
    };
    vi.stubGlobal('localStorage', fakeStorage);
    try {
      resetPrAttentionAckForTests();
      // First sight has failed comment read (no commentsObservedAt, no latestComment).
      const staleHeadA = pr({
        activity: {
          observedAt: '2026-12-01T12:00:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
        },
      });
      ensurePrAttentionBaseline('s1', staleHeadA);
      // Explicit head-only ack flushes synchronously without setting a commentCreatedAt watermark.
      const staleHeadB = pr({
        activity: {
          observedAt: '2026-12-01T12:01:00Z',
          headSha: 'b'.repeat(40),
          checks: 'passing',
        },
      });
      acknowledgePrAttention('s1', staleHeadB);

      // Simulate cold reload without touching `backing`: invalidate warm cache only.
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'qwen.webShell.prAttentionAck.v1',
        }),
      );

      const persisted = JSON.parse(
        backing.get('qwen.webShell.prAttentionAck.v1') ?? '{}',
      );
      const key = canonicalPrAckKey('s1', staleHeadB.url);
      expect(persisted[key]?.commentBaselined).toBe(false);
      expect(persisted[key]?.firstSightAt).toBe(
        Date.parse('2026-12-01T12:00:00Z'),
      );
      expect(persisted[key]?.commentCreatedAt).toBeUndefined();

      // After cold read, pre-view backlog stays silent while a genuinely newer comment alerts.
      const preViewBacklog = pr({
        activity: {
          observedAt: '2026-12-01T12:05:00Z',
          commentsObservedAt: '2026-12-01T12:05:00Z',
          headSha: 'b'.repeat(40),
          checks: 'passing',
          latestComment: {
            id: 'IC_backlog',
            createdAt: '2026-12-01T11:30:00Z',
            author: 'alice',
          },
        },
      });
      const postViewNew = pr({
        activity: {
          observedAt: '2026-12-01T12:05:00Z',
          commentsObservedAt: '2026-12-01T12:05:00Z',
          headSha: 'b'.repeat(40),
          checks: 'passing',
          latestComment: {
            id: 'IC_new',
            createdAt: '2026-12-01T12:04:00Z',
            author: 'bob',
          },
        },
      });
      expect(derivePrAttention('s1', preViewBacklog).hasNewComment).toBe(false);
      expect(derivePrAttention('s1', postViewNew).hasNewComment).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('merges concurrent cross-tab acknowledgements on flush without dropping the other tab entry (P3)', () => {
    const backing = new Map<string, string>();
    const fakeStorage = {
      getItem: vi.fn((k: string) => backing.get(k) ?? null),
      setItem: vi.fn((k: string, v: string) => {
        backing.set(k, v);
      }),
      removeItem: vi.fn((k: string) => {
        backing.delete(k);
      }),
    };
    vi.stubGlobal('localStorage', fakeStorage);
    try {
      resetPrAttentionAckForTests();
      const pr1 = pr({
        number: 1,
        url: 'https://github.com/QwenLM/qwen-code/pull/1',
        activity: {
          observedAt: '2026-12-01T10:00:00Z',
          commentsObservedAt: '2026-12-01T10:00:00Z',
          headSha: '1'.repeat(40),
          checks: 'passing',
        },
      });
      const pr2 = pr({
        number: 2,
        url: 'https://github.com/QwenLM/qwen-code/pull/2',
        activity: {
          observedAt: '2026-12-01T10:00:00Z',
          commentsObservedAt: '2026-12-01T10:00:00Z',
          headSha: '2'.repeat(40),
          checks: 'passing',
        },
      });
      // Tab B warms its cache on PR #2.
      ensurePrAttentionBaseline('s2', pr2);

      // Concurrently, Tab A writes an ack for PR #1 straight to localStorage
      // before Tab B receives any `storage` event.
      const key1 = canonicalPrAckKey('s1', pr1.url);
      const key2 = canonicalPrAckKey('s2', pr2.url);
      backing.set(
        'qwen.webShell.prAttentionAck.v1',
        JSON.stringify({
          [key1]: {
            headSha: '1'.repeat(40),
            commentBaselined: true,
            firstSightAt: Date.parse('2026-12-01T10:00:00Z'),
            updatedAt: Date.parse('2026-12-01T10:01:00Z'),
          },
          // Zero updatedAt without firstSightAt must not drag PR #2's
          // positive firstSightAt down to epoch 0 during merge.
          [key2]: {
            headSha: '2'.repeat(40),
            updatedAt: 0,
          },
        }),
      );

      // Tab B acknowledges PR #2 synchronously without having seen Tab A's event.
      acknowledgePrAttention('s2', {
        ...pr2,
        activity: {
          ...pr2.activity!,
          observedAt: '2026-12-01T10:02:00Z',
          headSha: '9'.repeat(40),
        },
      });

      const persisted = JSON.parse(
        backing.get('qwen.webShell.prAttentionAck.v1') ?? '{}',
      );
      expect(persisted[key1]?.headSha).toBe('1'.repeat(40));
      expect(persisted[key2]?.headSha).toBe('9'.repeat(40));
      expect(persisted[key2]?.firstSightAt).toBeGreaterThan(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the later-observed headSha and preserves contested firstSightAt and commentBaselined on cross-tab merge (R5-3 & R5-6)', () => {
    vi.useFakeTimers();
    const backing = new Map<string, string>();
    const fakeStorage = {
      getItem: vi.fn((k: string) => backing.get(k) ?? null),
      setItem: vi.fn((k: string, v: string) => {
        backing.set(k, v);
      }),
      removeItem: vi.fn((k: string) => {
        backing.delete(k);
      }),
    };
    vi.stubGlobal('localStorage', fakeStorage);
    try {
      // (1) R5-3: Tab B acknowledged head 'b' observed at 10:05; Tab A later
      // clicks its stale head 'a' snapshot observed at 10:00 (with higher
      // updatedAt). Merge must keep head 'b' so the cleared badge stays cleared.
      resetPrAttentionAckForTests();
      const headA = pr({
        number: 53,
        url: 'https://github.com/QwenLM/qwen-code/pull/53',
        activity: {
          observedAt: '2026-12-01T10:00:00Z',
          commentsObservedAt: '2026-12-01T10:00:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
        },
      });
      const headB = pr({
        number: 53,
        url: 'https://github.com/QwenLM/qwen-code/pull/53',
        activity: {
          observedAt: '2026-12-01T10:05:00Z',
          commentsObservedAt: '2026-12-01T10:05:00Z',
          headSha: 'b'.repeat(40),
          checks: 'passing',
        },
      });
      const key53 = canonicalPrAckKey('s53', headA.url);
      // Warm Tab A's cache on headA before Tab B writes headB straight to
      // localStorage (simulating an unprocessed cross-tab race so mergeAckRecord
      // actually merges disk headB against local stale headA).
      vi.setSystemTime(new Date('2026-12-01T10:00:01Z'));
      ensurePrAttentionBaseline('s53', headA);
      vi.setSystemTime(new Date('2026-12-01T10:05:01Z'));
      backing.set(
        'qwen.webShell.prAttentionAck.v1',
        JSON.stringify({
          [key53]: {
            headSha: 'b'.repeat(40),
            headObservedAt: '2026-12-01T10:05:00Z',
            commentBaselined: true,
            firstSightAt: Date.parse('2026-12-01T10:00:00Z'),
            updatedAt: Date.parse('2026-12-01T10:05:01Z'),
          },
        }),
      );
      // Tab A clicks later (10:06) while holding stale headA:
      vi.setSystemTime(new Date('2026-12-01T10:06:00Z'));
      acknowledgePrAttention('s53', headA);
      const afterStaleClick = JSON.parse(
        backing.get('qwen.webShell.prAttentionAck.v1') ?? '{}',
      );
      expect(afterStaleClick[key53]?.headSha).toBe('b'.repeat(40));
      expect(derivePrAttention('s53', headB).hasRemoteUpdate).toBe(false);

      // (2) R5-6a: disk has newer updatedAt (T2) and later firstSightAt (T1),
      // while local has earlier firstSightAt (T0 < T1) and older updatedAt (T0).
      // Merge must keep T0, not newer's T1.
      resetPrAttentionAckForTests();
      const T0 = Date.parse('2026-12-01T10:00:00Z');
      const T1 = Date.parse('2026-12-01T10:10:00Z');
      const T2 = Date.parse('2026-12-01T10:20:00Z');
      const pr56a = pr({
        number: 56,
        url: 'https://github.com/QwenLM/qwen-code/pull/56',
        activity: {
          observedAt: '2026-12-01T10:00:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
        },
      });
      const key56a = canonicalPrAckKey('s56a', pr56a.url);
      vi.setSystemTime(new Date(T0));
      // Warm cache with local entry at T0, then put a newer-updatedAt disk entry at T1/T2.
      ensurePrAttentionBaseline('s56a', pr56a);
      backing.set(
        'qwen.webShell.prAttentionAck.v1',
        JSON.stringify({
          [key56a]: {
            headSha: 'a'.repeat(40),
            headObservedAt: '2026-12-01T10:00:00Z',
            commentBaselined: false,
            firstSightAt: T1,
            updatedAt: T2,
          },
        }),
      );
      acknowledgePrAttention('s56a', pr56a);
      const merged56a = JSON.parse(
        backing.get('qwen.webShell.prAttentionAck.v1') ?? '{}',
      );
      expect(merged56a[key56a]?.firstSightAt).toBe(T0);

      // (3) R5-6b: disk has commentBaselined: true with older updatedAt (T0),
      // while local has commentBaselined: false with newer updatedAt (T1 > T0).
      // Merge must keep commentBaselined: true, not newer's false.
      resetPrAttentionAckForTests();
      const pr56b = pr({
        number: 57,
        url: 'https://github.com/QwenLM/qwen-code/pull/57',
        activity: {
          observedAt: '2026-12-01T10:10:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
        },
      });
      const key56b = canonicalPrAckKey('s56b', pr56b.url);
      backing.set(
        'qwen.webShell.prAttentionAck.v1',
        JSON.stringify({
          [key56b]: {
            headSha: 'a'.repeat(40),
            headObservedAt: '2026-12-01T10:00:00Z',
            commentBaselined: true,
            firstSightAt: T0,
            updatedAt: T0,
          },
        }),
      );
      // Warm local cache before reading disk: build a local unbaselined write at T1.
      vi.setSystemTime(new Date(T1));
      // Trigger a local write on an empty warm cache by briefly hiding backing on readStore,
      // then restoring backing before flushStoreSync reads disk.
      const savedDisk = backing.get('qwen.webShell.prAttentionAck.v1')!;
      backing.delete('qwen.webShell.prAttentionAck.v1');
      ensurePrAttentionBaseline('s56b', pr56b);
      backing.set('qwen.webShell.prAttentionAck.v1', savedDisk);
      acknowledgePrAttention('s56b', pr56b);
      const merged56b = JSON.parse(
        backing.get('qwen.webShell.prAttentionAck.v1') ?? '{}',
      );
      expect(merged56b[key56b]?.commentBaselined).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
  it('does not alert on a snapshot older than the acknowledged head, and round-trips the watermarks through a cold read', () => {
    const backing = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => void backing.set(k, v),
      removeItem: (k: string) => void backing.delete(k),
    });
    try {
      resetPrAttentionAckForTests();
      const mk = (sha: string, at: string, commentId?: string) =>
        pr({
          number: 71,
          url: 'https://github.com/QwenLM/qwen-code/pull/71',
          activity: {
            observedAt: at,
            commentsObservedAt: at,
            headSha: sha.repeat(40),
            checks: 'passing',
            ...(commentId
              ? {
                  latestComment: {
                    id: commentId,
                    createdAt: at,
                    author: 'alice',
                  },
                }
              : {}),
          },
        });
      const acknowledged = mk('b', '2026-12-01T10:05:00Z', 'IC_b');
      ensurePrAttentionBaseline('s71', mk('a', '2026-12-01T10:00:00Z'));
      acknowledgePrAttention('s71', acknowledged);

      // A stale projection (older observedAt, different head) must not alert:
      // the ack cannot move backwards, so such a badge would be unclearable.
      const stale = mk('a', '2026-12-01T10:00:00Z');
      expect(derivePrAttention('s71', stale).hasRemoteUpdate).toBe(false);

      // Cold read: drop the warm cache but keep the backing store, so the
      // ordering and comment watermarks must survive parseRawStore.
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'qwen.webShell.prAttentionAck.v1',
        }),
      );
      expect(derivePrAttention('s71', stale).hasRemoteUpdate).toBe(false);
      const persisted = JSON.parse(
        backing.get('qwen.webShell.prAttentionAck.v1') ?? '{}',
      );
      const key = canonicalPrAckKey('s71', acknowledged.url);
      expect(persisted[key]?.headObservedAt).toBe('2026-12-01T10:05:00Z');
      expect(persisted[key]?.commentId).toBe('IC_b');
      expect(persisted[key]?.commentCreatedAt).toBe('2026-12-01T10:05:00Z');

      // The comment watermark also survived: an older comment stays silent…
      expect(
        derivePrAttention('s71', mk('b', '2026-12-01T10:05:00Z', 'IC_a'))
          .hasNewComment,
      ).toBe(false);
      // …while a genuinely newer head and comment still alert.
      const newer = derivePrAttention(
        's71',
        mk('c', '2026-12-01T10:10:00Z', 'IC_c'),
      );
      expect(newer.hasRemoteUpdate).toBe(true);
      expect(newer.hasNewComment).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('alerts when the head changes within the same observation timestamp (E8)', () => {
    const backing = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => void backing.set(k, v),
      removeItem: (k: string) => void backing.delete(k),
    });
    try {
      resetPrAttentionAckForTests();
      const at = '2026-12-01T10:05:00Z';
      const mk = (sha: string) =>
        pr({
          number: 81,
          url: 'https://github.com/QwenLM/qwen-code/pull/81',
          activity: {
            observedAt: at,
            commentsObservedAt: at,
            headSha: sha.repeat(40),
            checks: 'passing',
          },
        });
      ensurePrAttentionBaseline('s81', mk('a'));
      acknowledgePrAttention('s81', mk('b'));
      // Same observedAt, new head: a real update the strict '>' comparison
      // used to silence — the shape the PR's own E2E spec drives.
      expect(derivePrAttention('s81', mk('c')).hasRemoteUpdate).toBe(true);
      // Contrastive arm: a strictly older snapshot stays silent.
      const older = pr({
        number: 81,
        url: 'https://github.com/QwenLM/qwen-code/pull/81',
        activity: {
          observedAt: '2026-12-01T10:00:00Z',
          commentsObservedAt: '2026-12-01T10:00:00Z',
          headSha: 'a'.repeat(40),
          checks: 'passing',
        },
      });
      expect(derivePrAttention('s81', older).hasRemoteUpdate).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('derives hasPendingCi only for open PRs whose checks rollup is pending', () => {
    const pending = pr({
      activity: {
        observedAt: '2026-12-01T10:00:00Z',
        checks: 'pending',
      },
    });
    const pendingState = derivePrAttention('s-pending', pending);
    expect(pendingState.hasPendingCi).toBe(true);
    expect(pendingState.hasFailingCi).toBe(false);

    for (const checks of ['passing', 'failing', 'none'] as const) {
      expect(
        derivePrAttention(
          's-pending',
          pr({ activity: { observedAt: '2026-12-01T10:00:00Z', checks } }),
        ).hasPendingCi,
      ).toBe(false);
    }

    for (const terminalState of ['merged', 'closed'] as const) {
      expect(
        derivePrAttention(
          's-pending',
          pr({
            state: terminalState,
            activity: {
              observedAt: '2026-12-01T10:00:00Z',
              checks: 'pending',
            },
          }),
        ).hasPendingCi,
      ).toBe(false);
    }
  });

  it('derives pending details independently of a failing aggregate', () => {
    const mixed = derivePrAttention(
      's-mixed-checks',
      pr({
        activity: {
          observedAt: '2026-12-01T10:00:00Z',
          checks: 'failing',
          failingChecks: ['CI / unit'],
          pendingChecks: ['CI / e2e'],
          pendingChecksTotal: 3,
        },
      }),
    );
    expect(mixed.hasFailingCi).toBe(true);
    expect(mixed.hasPendingCi).toBe(false);
    expect(mixed.pendingChecks).toEqual(['CI / e2e']);
    expect(mixed.pendingChecksCount).toBe(3);

    const legacy = derivePrAttention(
      's-legacy-checks',
      pr({
        activity: {
          observedAt: '2026-12-01T10:00:00Z',
          checks: 'pending',
        },
      }),
    );
    expect(legacy.hasPendingCi).toBe(true);
    expect(legacy.pendingChecksCount).toBe(0);
    expect(legacy.pendingChecks).toEqual([]);
  });

  it('derives isDraft, isMergeReady, isBehind, isMergeBlocked, and unresolved review threads with per-clause guards', () => {
    const baseClean = {
      observedAt: '2026-12-01T10:00:00Z',
      commentsObservedAt: '2026-12-01T10:00:00Z',
      mergeable: 'mergeable' as const,
      mergeStateStatus: 'clean' as const,
      checks: 'passing' as const,
      reviewDecision: 'approved' as const,
    };

    // CLEAN and HAS_HOOKS both yield isMergeReady when unblocked, including
    // repos without required reviews where reviewDecision is absent (R2-1).
    expect(
      derivePrAttention('s-mr', pr({ activity: baseClean })).isMergeReady,
    ).toBe(true);
    expect(
      derivePrAttention(
        's-mr',
        pr({ activity: { ...baseClean, mergeStateStatus: 'has_hooks' } }),
      ).isMergeReady,
    ).toBe(true);
    const { reviewDecision: _noDecision, ...cleanWithoutDecision } = baseClean;
    expect(
      derivePrAttention('s-mr', pr({ activity: cleanWithoutDecision }))
        .isMergeReady,
    ).toBe(true);

    // Each individual blocker clause prevents isMergeReady even if mergeStateStatus is clean.
    const blockers = [
      { isDraft: true },
      { mergeStateStatus: 'draft' as const },
      { mergeStateStatus: 'blocked' as const },
      { mergeStateStatus: 'behind' as const },
      { mergeStateStatus: 'unknown' as const },
      { mergeStateStatus: 'unstable' as const },
      { mergeable: 'conflicting' as const },
      { checks: 'failing' as const },
      { checks: 'pending' as const },
      { reviewDecision: 'changes_requested' as const },
      { reviewDecision: 'review_required' as const },
      { unresolvedReviewThreads: 1 },
      { commentsObservedAt: undefined },
      { commentsObservedAt: '2026-12-01T09:55:00Z' },
      {
        commentsObservedAt: undefined,
        latestComment: {
          id: 'IC_legacy',
          createdAt: '2026-12-01T09:50:00Z',
        },
      },
    ];
    for (const override of blockers) {
      expect(
        derivePrAttention(
          's-mr',
          pr({ activity: { ...baseClean, ...override } }),
        ).isMergeReady,
      ).toBe(false);
    }

    // isDraft triggers from either isDraft: true or mergeStateStatus: 'draft'.
    expect(
      derivePrAttention(
        's-mr',
        pr({ activity: { ...baseClean, isDraft: true } }),
      ).isDraft,
    ).toBe(true);
    expect(
      derivePrAttention(
        's-mr',
        pr({ activity: { ...baseClean, mergeStateStatus: 'draft' } }),
      ).isDraft,
    ).toBe(true);

    // isBehind requires behind + non-draft + non-conflicting.
    expect(
      derivePrAttention(
        's-mr',
        pr({ activity: { ...baseClean, mergeStateStatus: 'behind' } }),
      ).isBehind,
    ).toBe(true);
    expect(
      derivePrAttention(
        's-mr',
        pr({
          activity: {
            ...baseClean,
            mergeStateStatus: 'behind',
            mergeable: 'conflicting',
          },
        }),
      ).isBehind,
    ).toBe(false);
    expect(
      derivePrAttention(
        's-mr',
        pr({
          activity: {
            ...baseClean,
            isDraft: true,
            mergeStateStatus: 'behind',
          },
        }),
      ).isBehind,
    ).toBe(false);

    // isMergeBlocked surfaces only when no more specific blocker explains the gate.
    expect(
      derivePrAttention(
        's-mr',
        pr({ activity: { ...baseClean, mergeStateStatus: 'blocked' } }),
      ).isMergeBlocked,
    ).toBe(true);
    for (const explained of [
      { isDraft: true },
      { mergeable: 'conflicting' as const },
      { checks: 'failing' as const },
      { checks: 'pending' as const },
      { reviewDecision: 'changes_requested' as const },
      { reviewDecision: 'review_required' as const },
      { unresolvedReviewThreads: 2 },
      { commentsObservedAt: undefined },
      { commentsObservedAt: '2026-12-01T09:55:00Z' },
      {
        commentsObservedAt: undefined,
        latestComment: {
          id: 'IC_legacy',
          createdAt: '2026-12-01T09:50:00Z',
        },
      },
    ]) {
      expect(
        derivePrAttention(
          's-mr',
          pr({
            activity: {
              ...baseClean,
              mergeStateStatus: 'blocked',
              ...explained,
            },
          }),
        ).isMergeBlocked,
      ).toBe(false);
    }

    // Unresolved review threads count & truncation flag.
    const threaded = derivePrAttention(
      's-mr',
      pr({
        activity: {
          ...baseClean,
          unresolvedReviewThreads: 5,
          unresolvedReviewThreadsTruncated: true,
        },
      }),
    );
    expect(threaded.unresolvedReviewThreadsCount).toBe(5);
    expect(threaded.unresolvedReviewThreadsTruncated).toBe(true);
    expect(threaded.isMergeReady).toBe(false);
    const truncatedZero = derivePrAttention(
      's-mr',
      pr({
        activity: { ...baseClean, unresolvedReviewThreadsTruncated: true },
      }),
    );
    expect(truncatedZero.unresolvedReviewThreadsCount).toBe(0);
    expect(truncatedZero.unresolvedReviewThreadsTruncated).toBe(true);
    expect(truncatedZero.isMergeReady).toBe(false);
  });

  it('derives approvedBy logins and count while clearing them on terminal or legacy PRs', () => {
    const withApprovers = derivePrAttention(
      's-approvers',
      pr({
        activity: {
          observedAt: '2026-12-11T02:41:50Z',
          commentsObservedAt: '2026-12-11T02:41:50Z',
          reviewDecision: 'approved',
          approvedBy: ['yiliang114', 'qwen-code-review-bot'],
          approvedByTotal: 6,
        },
      }),
    );
    expect(withApprovers.approvedBy).toEqual([
      'yiliang114',
      'qwen-code-review-bot',
    ]);
    expect(withApprovers.approvedByCount).toBe(6);

    const legacy = derivePrAttention(
      's-approvers',
      pr({
        activity: {
          observedAt: '2026-12-11T02:41:50Z',
          reviewDecision: 'approved',
        },
      }),
    );
    expect(legacy.approvedBy).toEqual([]);
    expect(legacy.approvedByCount).toBe(0);

    const merged = derivePrAttention(
      's-approvers',
      pr({
        state: 'merged',
        activity: {
          observedAt: '2026-12-11T02:41:50Z',
          reviewDecision: 'approved',
          approvedBy: ['yiliang114'],
        },
      }),
    );
    expect(merged.approvedBy).toEqual([]);
    expect(merged.approvedByCount).toBe(0);
  });

  it('drops approver logins that outlived their approval: changes_requested or a missing decision clears them', () => {
    // Only a later comment read replaces the list, so it can still name a
    // reviewer whose approval GitHub's decision no longer counts.
    const activity = {
      observedAt: '2026-12-11T02:41:50Z',
      commentsObservedAt: '2026-12-11T02:41:50Z',
      approvedBy: ['yiliang114'],
      approvedByTotal: 2,
    };
    const changesRequested = derivePrAttention(
      's-approvers',
      pr({ activity: { ...activity, reviewDecision: 'changes_requested' } }),
    );
    expect(changesRequested.approvedBy).toEqual([]);
    expect(changesRequested.approvedByCount).toBe(0);

    const undecided = derivePrAttention('s-approvers', pr({ activity }));
    expect(undecided.approvedBy).toEqual([]);
    expect(undecided.approvedByCount).toBe(0);
  });
});
