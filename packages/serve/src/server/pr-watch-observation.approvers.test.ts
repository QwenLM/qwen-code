/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import {
  detectPrTransitions,
  observeWorkspacePrBindings,
  type PrWatchObservation,
} from './pr-watch-observation.js';
import { readPrWatchState, type PrWatchIdentity } from './pr-watch-store.js';

const IDENTITY: PrWatchIdentity = {
  host: 'github.com',
  repo: 'QwenLM/qwen-code',
  number: 19877,
};
const T0 = '2026-12-11T02:00:00.000Z';
const T1 = '2026-12-11T02:05:00.000Z';
const T2 = '2026-12-11T02:10:00.000Z';

function baseObservation(
  overrides: Partial<PrWatchObservation> = {},
): PrWatchObservation {
  return {
    state: 'open',
    headSha: 'a'.repeat(40),
    checks: 'passing',
    reviewDecision: 'approved',
    latestComment: null,
    unresolvedReviewThreads: 0,
    ...overrides,
  };
}

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fsp.rm(dir, { recursive: true, force: true })),
  );
});

describe('pr-watch-observation approvedBy persistence', () => {
  it('sanitizes, deduplicates, caps approvedBy at 5, and sets approvedByTotal only when distinct approvers exceed 5', () => {
    const deduped = detectPrTransitions(
      IDENTITY,
      undefined,
      baseObservation({
        approvedBy: ['yiliang114', 'YILIANG114', '  ', 'qwen\u202e-bot\n'],
      }),
      T0,
      new Set(),
    );
    expect(deduped.state.approvedBy).toEqual(['yiliang114', 'qwen-bot']);
    expect(deduped.state.approvedByTotal).toBeUndefined();

    const overflow = detectPrTransitions(
      IDENTITY,
      undefined,
      baseObservation({
        approvedBy: ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7'],
      }),
      T0,
      new Set(),
    );
    expect(overflow.state.approvedBy).toEqual(['u1', 'u2', 'u3', 'u4', 'u5']);
    expect(overflow.state.approvedByTotal).toBe(7);
  });

  it('preserves previous approvedBy when unobserved and clears it when an observation reports []', () => {
    const first = detectPrTransitions(
      IDENTITY,
      undefined,
      baseObservation({
        approvedBy: ['yiliang114', 'u2', 'u3', 'u4', 'u5', 'u6'],
      }),
      T0,
      new Set(),
    );
    expect(first.state.approvedBy).toEqual([
      'yiliang114',
      'u2',
      'u3',
      'u4',
      'u5',
    ]);
    expect(first.state.approvedByTotal).toBe(6);

    const preserved = detectPrTransitions(
      IDENTITY,
      first.state,
      baseObservation({
        latestComment: undefined,
        unresolvedReviewThreads: undefined,
        approvedBy: undefined,
      }),
      T1,
      new Set(),
    );
    expect(preserved.state.approvedBy).toEqual(first.state.approvedBy);
    expect(preserved.state.approvedByTotal).toBe(6);

    const cleared = detectPrTransitions(
      IDENTITY,
      preserved.state,
      baseObservation({
        reviewDecision: 'review_required',
        approvedBy: [],
      }),
      T2,
      new Set(),
    );
    // `[]` is the persisted "nobody approved": a projection must be able to
    // tell it from "never learned", which keeps an older snapshot's approvers.
    expect(cleared.state.approvedBy).toEqual([]);
    expect(cleared.state.approvedByTotal).toBeUndefined();

    // A later unobserved read carries the known-empty list instead of
    // dropping back to "never learned".
    const carriedEmpty = detectPrTransitions(
      IDENTITY,
      cleared.state,
      baseObservation({
        latestComment: undefined,
        unresolvedReviewThreads: undefined,
        approvedBy: undefined,
      }),
      T2,
      new Set(),
    );
    expect(carriedEmpty.state.approvedBy).toEqual([]);
    expect(carriedEmpty.state.approvedByTotal).toBeUndefined();
  });

  it('forwards approvedBy from viewCommentActivity into persisted watch state', async () => {
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-approvers-'),
    );
    tempDirs.push(watchDir);

    const result = await observeWorkspacePrBindings(
      [
        {
          sessionId: 'session-1',
          workspaceCwd: watchDir,
          prs: [
            {
              number: 19877,
              url: 'https://github.com/QwenLM/qwen-code/pull/19877',
              state: 'open',
            },
          ],
        },
      ],
      {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        eventsForHost: () => new Set(),
        viewPullRequest: async () => ({
          kind: 'ok',
          view: {
            url: 'https://github.com/QwenLM/qwen-code/pull/19877',
            title: 'Test PR',
            state: 'open',
            headSha: 'a'.repeat(40),
            checks: 'passing',
            reviewDecision: 'approved',
            failingChecks: [],
          },
        }),
        viewCommentActivity: async () => ({
          kind: 'ok',
          unresolvedReviewThreads: 0,
          approvedBy: ['yiliang114', 'qwen-code-review-bot'],
        }),
        now: () => Date.parse(T0),
      },
    );

    expect(result.observed).toBe(1);
    const stored = await readPrWatchState(watchDir, IDENTITY);
    expect(stored.kind).toBe('state');
    if (stored.kind !== 'state') throw new Error('expected watch state');
    expect(stored.state.approvedBy).toEqual([
      'yiliang114',
      'qwen-code-review-bot',
    ]);
  });

  it('sanitizes, caps, preserves, and clears changesRequestedBy and unresolvedReviewThreadAuthors', () => {
    const first = detectPrTransitions(
      IDENTITY,
      undefined,
      baseObservation({
        reviewDecision: 'changes_requested',
        changesRequestedBy: [
          'qwen-code-review-bot',
          'alice',
          'ALICE',
          'bob',
          'carol',
          'dave',
          'eve',
        ],
        unresolvedReviewThreads: 19,
        unresolvedReviewThreadAuthors: [
          { author: 'qwen-code-review-bot', count: 13 },
          { author: 'alice', count: 1 },
          { author: 'Alice', count: 1 },
          { author: 'bob', count: 1 },
          { author: 'carol', count: 1 },
          { author: 'dave', count: 1 },
          { author: 'eve', count: 1 },
        ],
      }),
      T0,
      new Set(),
    );
    expect(first.state.changesRequestedBy).toEqual([
      'qwen-code-review-bot',
      'alice',
      'bob',
      'carol',
      'dave',
    ]);
    expect(first.state.changesRequestedByTotal).toBe(6);
    expect(first.state.unresolvedReviewThreads).toBe(19);
    expect(first.state.unresolvedReviewThreadAuthors).toEqual([
      { author: 'qwen-code-review-bot', count: 13 },
      { author: 'alice', count: 2 },
      { author: 'bob', count: 1 },
      { author: 'carol', count: 1 },
      { author: 'dave', count: 1 },
    ]);
    expect(first.state.unresolvedReviewThreadAuthorsTotal).toBe(6);

    // Failed comment read preserves both attribution slices and their totals.
    const preserved = detectPrTransitions(
      IDENTITY,
      first.state,
      baseObservation({
        reviewDecision: 'changes_requested',
        latestComment: undefined,
        unresolvedReviewThreads: undefined,
        unresolvedReviewThreadAuthors: undefined,
        changesRequestedBy: undefined,
      }),
      T1,
      new Set(),
    );
    expect(preserved.state.changesRequestedBy).toEqual(
      first.state.changesRequestedBy,
    );
    expect(preserved.state.changesRequestedByTotal).toBe(6);
    expect(preserved.state.unresolvedReviewThreadAuthors).toEqual(
      first.state.unresolvedReviewThreadAuthors,
    );
    expect(preserved.state.unresolvedReviewThreadAuthorsTotal).toBe(6);

    // Observed zero blockers and zero unresolved threads clears both.
    const cleared = detectPrTransitions(
      IDENTITY,
      preserved.state,
      baseObservation({
        reviewDecision: 'approved',
        changesRequestedBy: [],
        unresolvedReviewThreads: 0,
        unresolvedReviewThreadAuthors: undefined,
      }),
      T2,
      new Set(),
    );
    expect(cleared.state.changesRequestedBy).toEqual([]);
    expect(cleared.state.changesRequestedByTotal).toBeUndefined();
    expect(cleared.state.unresolvedReviewThreads).toBeUndefined();
    expect(cleared.state.unresolvedReviewThreadAuthors).toBeUndefined();
    expect(cleared.state.unresolvedReviewThreadAuthorsTotal).toBeUndefined();
  });

  it('forwards changesRequestedBy and unresolvedReviewThreadAuthors from viewCommentActivity into persisted watch state', async () => {
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-review-attr-'),
    );
    tempDirs.push(watchDir);

    const result = await observeWorkspacePrBindings(
      [
        {
          sessionId: 'session-1',
          workspaceCwd: watchDir,
          prs: [
            {
              number: 19877,
              url: 'https://github.com/QwenLM/qwen-code/pull/19877',
              state: 'open',
            },
          ],
        },
      ],
      {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        eventsForHost: () => new Set(),
        viewPullRequest: async () => ({
          kind: 'ok',
          view: {
            url: 'https://github.com/QwenLM/qwen-code/pull/19877',
            title: 'Test PR',
            state: 'open',
            headSha: 'a'.repeat(40),
            checks: 'passing',
            reviewDecision: 'changes_requested',
            failingChecks: [],
          },
        }),
        viewCommentActivity: async () => ({
          kind: 'ok',
          unresolvedReviewThreads: 13,
          unresolvedReviewThreadAuthors: [
            { author: 'qwen-code-review-bot', count: 13 },
          ],
          approvedBy: [],
          changesRequestedBy: ['qwen-code-review-bot'],
        }),
        now: () => Date.parse(T0),
      },
    );

    expect(result.observed).toBe(1);
    const stored = await readPrWatchState(watchDir, IDENTITY);
    expect(stored.kind).toBe('state');
    if (stored.kind !== 'state') throw new Error('expected watch state');
    expect(stored.state.changesRequestedBy).toEqual(['qwen-code-review-bot']);
    expect(stored.state.unresolvedReviewThreads).toBe(13);
    expect(stored.state.unresolvedReviewThreadAuthors).toEqual([
      { author: 'qwen-code-review-bot', count: 13 },
    ]);
  });

  it('updates and clears changesRequestedBy and unresolvedReviewThreadAuthors on comment-only fingerprint refreshes', async () => {
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-comment-only-'),
    );
    tempDirs.push(watchDir);

    const url = 'https://github.com/QwenLM/qwen-code/pull/19877';
    const baseBindings = [
      {
        sessionId: 'session-1',
        workspaceCwd: watchDir,
        prs: [{ number: 19877, url, state: 'open' as const }],
      },
    ];
    const viewPullRequest = vi.fn(async () => ({
      kind: 'ok' as const,
      view: {
        url,
        title: 'Test PR',
        state: 'open' as const,
        headSha: 'a'.repeat(40),
        checks: 'passing' as const,
        reviewDecision: 'changes_requested' as const,
        failingChecks: [],
      },
    }));

    // Seed baseline with stored fingerprint so the next tick takes the
    // comment-only fast path (status unchanged, remarks changed).
    await observeWorkspacePrBindings(baseBindings, {
      watchDir,
      locks: new PathMutexRegistry(),
      allowedHosts: new Set(['github.com']),
      eventsForHost: () => new Set(),
      viewWatchFingerprintsBatch: async () =>
        new Map([
          [
            url,
            {
              kind: 'ok',
              fingerprint: {
                state: 'open',
                headSha: 'a'.repeat(40),
                status: 'status-v1',
                remarks: 'remarks-v1',
                inFlight: false,
              },
            },
          ],
        ]),
      viewPullRequest,
      viewCommentActivity: async () => ({
        kind: 'ok',
        reviewDecision: 'changes_requested',
        unresolvedReviewThreads: 13,
        unresolvedReviewThreadAuthors: [
          { author: 'qwen-code-review-bot', count: 13 },
        ],
        approvedBy: [],
        changesRequestedBy: ['qwen-code-review-bot'],
      }),
      now: () => Date.parse(T0),
    });
    expect(viewPullRequest).toHaveBeenCalledTimes(1);

    // Comment-only update: new multi-author threads & blockers, status unchanged.
    await observeWorkspacePrBindings(baseBindings, {
      watchDir,
      locks: new PathMutexRegistry(),
      allowedHosts: new Set(['github.com']),
      eventsForHost: () => new Set(),
      viewWatchFingerprintsBatch: async () =>
        new Map([
          [
            url,
            {
              kind: 'ok',
              fingerprint: {
                state: 'open',
                headSha: 'a'.repeat(40),
                status: 'status-v1',
                remarks: 'remarks-v2',
                inFlight: false,
              },
            },
          ],
        ]),
      viewPullRequest,
      viewCommentActivity: async () => ({
        kind: 'ok',
        reviewDecision: 'changes_requested',
        unresolvedReviewThreads: 6,
        unresolvedReviewThreadAuthors: [
          { author: 'a', count: 1 },
          { author: 'b', count: 1 },
          { author: 'c', count: 1 },
          { author: 'd', count: 1 },
          { author: 'e', count: 1 },
          { author: 'f', count: 1 },
        ],
        approvedBy: [],
        changesRequestedBy: ['a', 'b', 'c', 'd', 'e', 'f'],
      }),
      now: () => Date.parse(T1),
    });
    expect(viewPullRequest).toHaveBeenCalledTimes(1);
    const updated = await readPrWatchState(watchDir, IDENTITY);
    expect(updated.kind).toBe('state');
    if (updated.kind !== 'state') throw new Error('expected watch state');
    expect(updated.state.changesRequestedBy).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(updated.state.changesRequestedByTotal).toBe(6);
    expect(updated.state.unresolvedReviewThreadAuthors).toHaveLength(5);
    expect(updated.state.unresolvedReviewThreadAuthorsTotal).toBe(6);

    // Comment-only clear: blockers dismissed and threads resolved.
    await observeWorkspacePrBindings(baseBindings, {
      watchDir,
      locks: new PathMutexRegistry(),
      allowedHosts: new Set(['github.com']),
      eventsForHost: () => new Set(),
      viewWatchFingerprintsBatch: async () =>
        new Map([
          [
            url,
            {
              kind: 'ok',
              fingerprint: {
                state: 'open',
                headSha: 'a'.repeat(40),
                status: 'status-v1',
                remarks: 'remarks-v3',
                inFlight: false,
              },
            },
          ],
        ]),
      viewPullRequest,
      viewCommentActivity: async () => ({
        kind: 'ok',
        reviewDecision: 'approved',
        unresolvedReviewThreads: 0,
        approvedBy: ['alice'],
        changesRequestedBy: [],
      }),
      now: () => Date.parse(T2),
    });
    expect(viewPullRequest).toHaveBeenCalledTimes(1);
    const cleared = await readPrWatchState(watchDir, IDENTITY);
    expect(cleared.kind).toBe('state');
    if (cleared.kind !== 'state') throw new Error('expected watch state');
    expect(cleared.state.changesRequestedBy).toEqual([]);
    expect(cleared.state.changesRequestedByTotal).toBeUndefined();
    expect(cleared.state.unresolvedReviewThreads).toBeUndefined();
    expect(cleared.state.unresolvedReviewThreadAuthors).toBeUndefined();
    expect(cleared.state.unresolvedReviewThreadAuthorsTotal).toBeUndefined();
  });

  it('ignores negative unresolvedReviewThreads on comment-only refreshes without clearing persisted attribution', async () => {
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-attr-adversarial-'),
    );
    tempDirs.push(watchDir);

    const url = 'https://github.com/QwenLM/qwen-code/pull/19877';
    const baseBindings = [
      {
        sessionId: 'session-1',
        workspaceCwd: watchDir,
        prs: [{ number: 19877, url, state: 'open' as const }],
      },
    ];
    const viewPullRequest = vi.fn(async () => ({
      kind: 'ok' as const,
      view: {
        url,
        title: 'Test PR',
        state: 'open' as const,
        headSha: 'a'.repeat(40),
        checks: 'passing' as const,
        reviewDecision: 'changes_requested' as const,
        failingChecks: [],
      },
    }));

    // Seed with attribution.
    await observeWorkspacePrBindings(baseBindings, {
      watchDir,
      locks: new PathMutexRegistry(),
      allowedHosts: new Set(['github.com']),
      eventsForHost: () => new Set(),
      viewWatchFingerprintsBatch: async () =>
        new Map([
          [
            url,
            {
              kind: 'ok',
              fingerprint: {
                state: 'open',
                headSha: 'a'.repeat(40),
                status: 'status-v1',
                remarks: 'remarks-v1',
                inFlight: false,
              },
            },
          ],
        ]),
      viewPullRequest,
      viewCommentActivity: async () => ({
        kind: 'ok',
        reviewDecision: 'changes_requested',
        unresolvedReviewThreads: 13,
        unresolvedReviewThreadAuthors: [
          { author: 'qwen-code-review-bot', count: 13 },
        ],
        approvedBy: ['approver'],
        changesRequestedBy: ['qwen-code-review-bot'],
      }),
      now: () => Date.parse(T0),
    });

    // Negative thread count on comment-only refresh must preserve threads,
    // authors, and commentsObservedAt instead of treating -1 as zero.
    await observeWorkspacePrBindings(baseBindings, {
      watchDir,
      locks: new PathMutexRegistry(),
      allowedHosts: new Set(['github.com']),
      eventsForHost: () => new Set(),
      viewWatchFingerprintsBatch: async () =>
        new Map([
          [
            url,
            {
              kind: 'ok',
              fingerprint: {
                state: 'open',
                headSha: 'a'.repeat(40),
                status: 'status-v1',
                remarks: 'remarks-v2',
                inFlight: false,
              },
            },
          ],
        ]),
      viewPullRequest,
      viewCommentActivity: async () => ({
        kind: 'ok',
        unresolvedReviewThreads: -1,
      }),
      now: () => Date.parse(T1),
    });
    const afterNegative = await readPrWatchState(watchDir, IDENTITY);
    expect(afterNegative.kind).toBe('state');
    if (afterNegative.kind !== 'state') throw new Error('expected watch state');
    expect(afterNegative.state.commentsObservedAt).toBe(T0);
    expect(afterNegative.state.unresolvedReviewThreads).toBe(13);
    expect(afterNegative.state.unresolvedReviewThreadAuthors).toEqual([
      { author: 'qwen-code-review-bot', count: 13 },
    ]);
    expect(afterNegative.state.watchFingerprint?.remarksComplete).toBe(false);
  });

  it('forwards persisted reviewer attribution to onAutofixObservation when status changes with unchanged remarks', async () => {
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-attr-autofix-fwd-'),
    );
    tempDirs.push(watchDir);

    const url = 'https://github.com/QwenLM/qwen-code/pull/19877';
    const baseBindings = [
      {
        sessionId: 'session-1',
        workspaceCwd: watchDir,
        prs: [{ number: 19877, url, state: 'open' as const }],
      },
    ];
    const forwarded: Array<Record<string, unknown>> = [];
    const viewPullRequest = vi.fn(async () => ({
      kind: 'ok' as const,
      view: {
        url,
        title: 'Test PR',
        state: 'open' as const,
        headSha: 'a'.repeat(40),
        checks: 'passing' as const,
        reviewDecision: 'changes_requested' as const,
        failingChecks: [],
      },
    }));

    await observeWorkspacePrBindings(baseBindings, {
      watchDir,
      locks: new PathMutexRegistry(),
      allowedHosts: new Set(['github.com']),
      eventsForHost: () => new Set(),
      viewWatchFingerprintsBatch: async () =>
        new Map([
          [
            url,
            {
              kind: 'ok',
              fingerprint: {
                state: 'open',
                headSha: 'a'.repeat(40),
                status: 'status-v1',
                remarks: 'remarks-v1',
                inFlight: false,
              },
            },
          ],
        ]),
      viewPullRequest,
      viewCommentActivity: async () => ({
        kind: 'ok',
        reviewDecision: 'changes_requested',
        unresolvedReviewThreads: 13,
        unresolvedReviewThreadAuthors: [
          { author: 'qwen-code-review-bot', count: 13 },
        ],
        approvedBy: ['approver'],
        changesRequestedBy: ['qwen-code-review-bot'],
      }),
      now: () => Date.parse(T0),
    });

    // Status changes while remarks match: comment query is skipped, so
    // onAutofixObservation must receive the persisted attribution slice.
    await observeWorkspacePrBindings(baseBindings, {
      watchDir,
      locks: new PathMutexRegistry(),
      allowedHosts: new Set(['github.com']),
      eventsForHost: () => new Set(),
      viewWatchFingerprintsBatch: async () =>
        new Map([
          [
            url,
            {
              kind: 'ok',
              fingerprint: {
                state: 'open',
                headSha: 'a'.repeat(40),
                status: 'status-v2',
                remarks: 'remarks-v1',
                inFlight: false,
              },
            },
          ],
        ]),
      viewPullRequest,
      viewCommentActivity: async () => {
        throw new Error('comment query should be skipped when remarks match');
      },
      onAutofixObservation: async (_u, obs) => {
        forwarded.push(obs as unknown as Record<string, unknown>);
      },
      now: () => Date.parse(T1),
    });
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]?.['approvedBy']).toEqual(['approver']);
    expect(forwarded[0]?.['changesRequestedBy']).toEqual([
      'qwen-code-review-bot',
    ]);
    expect(forwarded[0]?.['unresolvedReviewThreadAuthors']).toEqual([
      { author: 'qwen-code-review-bot', count: 13 },
    ]);
  });

  it('forwards overflow attribution totals to onAutofixObservation and keeps them in detectPrTransitions', async () => {
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-attr-totals-'),
    );
    tempDirs.push(watchDir);

    const url = 'https://github.com/QwenLM/qwen-code/pull/19877';
    const baseBindings = [
      {
        sessionId: 'session-1',
        workspaceCwd: watchDir,
        prs: [{ number: 19877, url, state: 'open' as const }],
      },
    ];
    const forwarded: PrWatchObservation[] = [];
    const viewPullRequest = vi.fn(async () => ({
      kind: 'ok' as const,
      view: {
        url,
        title: 'Test PR',
        state: 'open' as const,
        headSha: 'a'.repeat(40),
        checks: 'passing' as const,
        reviewDecision: 'changes_requested' as const,
        failingChecks: [],
      },
    }));
    const sevenApprovers = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'];
    const sevenRequesters = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7'];
    const sevenAuthors = sevenApprovers.map((author) => ({
      author,
      count: 1,
    }));

    await observeWorkspacePrBindings(baseBindings, {
      watchDir,
      locks: new PathMutexRegistry(),
      allowedHosts: new Set(['github.com']),
      eventsForHost: () => new Set(),
      viewWatchFingerprintsBatch: async () =>
        new Map([
          [
            url,
            {
              kind: 'ok',
              fingerprint: {
                state: 'open',
                headSha: 'a'.repeat(40),
                status: 'status-v1',
                remarks: 'remarks-v1',
                inFlight: false,
              },
            },
          ],
        ]),
      viewPullRequest,
      viewCommentActivity: async () => ({
        kind: 'ok',
        reviewDecision: 'changes_requested',
        unresolvedReviewThreads: 7,
        unresolvedReviewThreadAuthors: sevenAuthors,
        approvedBy: sevenApprovers,
        changesRequestedBy: sevenRequesters,
      }),
      now: () => Date.parse(T0),
    });
    const first = await readPrWatchState(watchDir, IDENTITY);
    expect(first.kind).toBe('state');
    if (first.kind !== 'state') throw new Error('expected watch state');
    expect(first.state.approvedBy).toHaveLength(5);
    expect(first.state.approvedByTotal).toBe(7);
    expect(first.state.changesRequestedByTotal).toBe(7);
    expect(first.state.unresolvedReviewThreadAuthorsTotal).toBe(7);

    await observeWorkspacePrBindings(baseBindings, {
      watchDir,
      locks: new PathMutexRegistry(),
      allowedHosts: new Set(['github.com']),
      eventsForHost: () => new Set(),
      viewWatchFingerprintsBatch: async () =>
        new Map([
          [
            url,
            {
              kind: 'ok',
              fingerprint: {
                state: 'open',
                headSha: 'a'.repeat(40),
                status: 'status-v2',
                remarks: 'remarks-v1',
                inFlight: false,
              },
            },
          ],
        ]),
      viewPullRequest,
      viewCommentActivity: async () => {
        throw new Error('comment query should be skipped when remarks match');
      },
      onAutofixObservation: async (_u, obs) => {
        forwarded.push(obs);
      },
      now: () => Date.parse(T1),
    });
    expect(forwarded).toHaveLength(1);
    const forwardedObs = forwarded[0]!;
    expect(forwardedObs.approvedBy).toHaveLength(5);
    expect(forwardedObs.approvedByTotal).toBe(7);
    expect(forwardedObs.changesRequestedBy).toHaveLength(5);
    expect(forwardedObs.changesRequestedByTotal).toBe(7);
    expect(forwardedObs.unresolvedReviewThreadAuthors).toHaveLength(5);
    expect(forwardedObs.unresolvedReviewThreadAuthorsTotal).toBe(7);

    const next = detectPrTransitions(
      IDENTITY,
      first.state,
      forwardedObs,
      T2,
      new Set(),
    );
    expect(next.state.approvedBy).toEqual(['a1', 'a2', 'a3', 'a4', 'a5']);
    expect(next.state.approvedByTotal).toBe(7);
    expect(next.state.changesRequestedByTotal).toBe(7);
    expect(next.state.unresolvedReviewThreadAuthorsTotal).toBe(7);
  });
});
