/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  FetchGitHubPullRequestCommentActivityResult,
  FetchGitHubPullRequestViewResult,
  FetchGitHubPullRequestWatchFingerprintResult,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import type { SessionPrBindingSummary } from '../routes/session-pr-bindings.js';
import {
  observeWorkspacePrBindings,
  prWatchIdentityFromUrl,
} from './pr-watch-observation.js';
import {
  readPrWatchState,
  writePrWatchState,
  type PrWatchState,
} from './pr-watch-store.js';

const HEAD = 'a'.repeat(40);
const T0 = '2026-12-16T00:00:00.000Z';
const T0_MS = Date.parse(T0);
const INTERVAL = 5 * 60_000;
const URL = 'https://github.com/o/r/pull/42';
const IDENTITY = prWatchIdentityFromUrl(URL)!;

const BINDING: SessionPrBindingSummary = {
  sessionId: 's-42',
  workspaceCwd: '/ws',
  updatedAt: T0,
  prs: [{ number: 42, url: URL, role: 'fix' }],
};

function fingerprint() {
  return {
    state: 'open' as const,
    headSha: HEAD,
    status: 'OPEN MERGEABLE aaaa SUCCESS:1  0',
    remarks: '1  0  0',
    inFlight: false,
  };
}

describe('pr-watch attention wiring and quiet renewal', () => {
  let watchDir: string;
  let locks: PathMutexRegistry;

  beforeEach(() => {
    watchDir = mkdtempSync(path.join(tmpdir(), 'pr-watch-attn-renew-'));
    locks = new PathMutexRegistry();
  });

  afterEach(() => {
    rmSync(watchDir, { recursive: true, force: true });
  });

  it('persists review attention from the tick wiring and its interval', async () => {
    const fpBatch = vi.fn(
      async (
        urls: readonly string[],
      ): Promise<Map<string, FetchGitHubPullRequestWatchFingerprintResult>> =>
        new Map(
          urls.map((url) => [
            url,
            { kind: 'ok' as const, fingerprint: fingerprint() },
          ]),
        ),
    );
    const comments = vi.fn(
      async (): Promise<FetchGitHubPullRequestCommentActivityResult> => ({
        kind: 'ok',
        unresolvedReviewThreads: 0,
        reviewDecision: 'changes_requested',
        attentionReview: {
          headSha: HEAD,
          requestKey: 'r1',
          targetsCurrentHead: true,
          noThreads: true,
        },
      }),
    );
    const view = vi.fn(
      async (url: string): Promise<FetchGitHubPullRequestViewResult> => ({
        kind: 'ok',
        view: {
          url,
          title: 'PR',
          headSha: HEAD,
          state: 'open',
          mergeable: 'mergeable',
          checks: 'passing',
          reviewDecision: 'changes_requested',
          failingChecks: [],
          pendingChecks: [],
        },
      }),
    );
    await observeWorkspacePrBindings(
      [BINDING],
      {
        watchDir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewWatchFingerprintsBatch: fpBatch,
        viewPullRequest: view,
        viewCommentActivity: comments,
        now: () => T0_MS,
      },
      { intervalMs: INTERVAL },
    );
    const read = await readPrWatchState(watchDir, IDENTITY);
    expect(read.kind).toBe('state');
    if (read.kind !== 'state') throw new Error('expected state');
    expect(read.state.inboxAttention).toMatchObject({
      headSha: HEAD,
      observedAt: T0,
      validUntil: new Date(T0_MS + 2 * INTERVAL).toISOString(),
      complete: true,
      reasons: [
        {
          kind: 'review',
          key: 'r1',
          state: 'action',
          evidence: 'changes_requested',
        },
      ],
    });
  });

  it('reuses waiting attention on a detail-only tick with an unchanged remarks fingerprint', async () => {
    const fp = fingerprint();
    const state: PrWatchState = {
      pr: IDENTITY,
      state: 'open',
      headSha: HEAD,
      observedAt: T0,
      detailObservedAt: T0,
      commentsObservedAt: T0,
      checks: 'pending',
      reviewDecision: 'changes_requested',
      mergeableObserved: 'mergeable',
      mergeStateStatus: 'blocked',
      watchFingerprint: {
        status: 'stale-status',
        remarks: fp.remarks,
        observedAt: T0,
        inFlight: false,
        remarksComplete: true,
      },
      evalState: {
        startedAt: T0,
        headSha: HEAD,
        failedChecks: [],
        passed: false,
        passedChecks: [],
        checksPending: true,
        checksAwaitedSince: T0,
        conflicting: false,
      },
      inboxAttention: {
        headSha: HEAD,
        observedAt: T0,
        validUntil: new Date(T0_MS + 2 * INTERVAL).toISOString(),
        complete: true,
        reasons: [
          {
            kind: 'review',
            key: 'r1',
            state: 'waiting',
            evidence: 'rerequested',
          },
        ],
      },
    };
    await writePrWatchState(watchDir, IDENTITY, state);
    const comments = vi.fn();
    const view = vi.fn(async (url: string) => ({
      kind: 'ok' as const,
      view: {
        url,
        title: 'PR',
        headSha: HEAD,
        state: 'open' as const,
        mergeable: 'mergeable' as const,
        mergeStateStatus: 'blocked' as const,
        checks: 'pending' as const,
        reviewDecision: 'changes_requested' as const,
        failingChecks: [],
        pendingChecks: ['CI'],
      },
    }));
    const later = T0_MS + INTERVAL;
    const result = await observeWorkspacePrBindings(
      [BINDING],
      {
        watchDir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewWatchFingerprintsBatch: async () =>
          new Map([[URL, { kind: 'ok' as const, fingerprint: fp }]]),
        viewPullRequest: view,
        viewCommentActivity: comments,
        now: () => later,
      },
      { intervalMs: INTERVAL },
    );
    expect(result).toMatchObject({ observed: 1, failed: 0 });
    expect(view).toHaveBeenCalledTimes(1);
    expect(comments).not.toHaveBeenCalled();
    const read = await readPrWatchState(watchDir, IDENTITY);
    expect(read.kind).toBe('state');
    if (read.kind !== 'state') throw new Error('expected state');
    expect(read.state.commentsObservedAt).toBe(T0);
    expect(read.state.watchFingerprint?.observedAt).toBe(T0);
    expect(read.state.inboxAttention).toMatchObject({
      complete: true,
      validUntil: new Date(later + 2 * INTERVAL).toISOString(),
      reasons: [
        {
          kind: 'review',
          key: 'r1',
          state: 'waiting',
          evidence: 'rerequested',
        },
      ],
    });
  });

  it('persists review attention from a comment-only tick', async () => {
    const fp = fingerprint();
    const state: PrWatchState = {
      pr: IDENTITY,
      state: 'open',
      headSha: HEAD,
      observedAt: T0,
      detailObservedAt: T0,
      commentsObservedAt: T0,
      checks: 'passing',
      reviewDecision: 'changes_requested',
      mergeableObserved: 'mergeable',
      mergeStateStatus: 'clean',
      watchFingerprint: {
        status: fp.status,
        remarks: 'old-remarks',
        observedAt: T0,
        inFlight: false,
        remarksComplete: true,
      },
      evalState: {
        startedAt: T0,
        headSha: HEAD,
        failedChecks: [],
        passed: true,
        passedChecks: ['ci'],
        checksPending: false,
        checksAwaitedSince: null,
        conflicting: false,
      },
      inboxAttention: {
        headSha: HEAD,
        observedAt: T0,
        validUntil: new Date(T0_MS + 2 * INTERVAL).toISOString(),
        complete: false,
        reasons: [
          {
            kind: 'review',
            key: 'r1',
            state: 'unknown',
            evidence: 'prior_review',
          },
        ],
      },
    };
    await writePrWatchState(watchDir, IDENTITY, state);
    const view = vi.fn();
    const comments = vi.fn(
      async (): Promise<FetchGitHubPullRequestCommentActivityResult> => ({
        kind: 'ok',
        unresolvedReviewThreads: 0,
        reviewDecision: 'changes_requested',
        attentionReview: {
          headSha: HEAD,
          requestKey: 'r1',
          targetsCurrentHead: false,
          noThreads: true,
          rerequestedAt: T0_MS + 60_000,
          headPushedAt: T0_MS - 60_000,
        },
      }),
    );
    const later = T0_MS + INTERVAL;
    const newerFp = { ...fp, remarks: 'remarks-v2' };
    const result = await observeWorkspacePrBindings(
      [BINDING],
      {
        watchDir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewWatchFingerprintsBatch: async () =>
          new Map([[URL, { kind: 'ok' as const, fingerprint: newerFp }]]),
        viewPullRequest: view,
        viewCommentActivity: comments,
        now: () => later,
      },
      { intervalMs: INTERVAL },
    );
    expect(result).toMatchObject({ observed: 1, failed: 0 });
    expect(view).not.toHaveBeenCalled();
    expect(comments).toHaveBeenCalledTimes(1);
    const read = await readPrWatchState(watchDir, IDENTITY);
    expect(read.kind).toBe('state');
    if (read.kind !== 'state') throw new Error('expected state');
    expect(read.state.commentsObservedAt).toBe(new Date(later).toISOString());
    expect(read.state.watchFingerprint?.remarks).toBe('remarks-v2');
    expect(read.state.inboxAttention).toMatchObject({
      complete: true,
      validUntil: new Date(later + 2 * INTERVAL).toISOString(),
      reasons: [
        {
          kind: 'review',
          key: 'r1',
          state: 'waiting',
          evidence: 'rerequested',
        },
      ],
    });
  });

  it('renews a complete waiting summary on a fingerprint-matched quiet tick without queries', async () => {
    const fp = fingerprint();
    const state: PrWatchState = {
      pr: IDENTITY,
      state: 'open',
      headSha: HEAD,
      observedAt: T0,
      detailObservedAt: T0,
      commentsObservedAt: T0,
      checks: 'passing',
      reviewDecision: 'changes_requested',
      mergeableObserved: 'mergeable',
      mergeStateStatus: 'clean',
      watchFingerprint: {
        status: fp.status,
        remarks: fp.remarks,
        observedAt: T0,
        inFlight: false,
        remarksComplete: true,
      },
      evalState: {
        startedAt: T0,
        headSha: HEAD,
        failedChecks: [],
        passed: true,
        passedChecks: ['ci'],
        checksPending: false,
        checksAwaitedSince: null,
        conflicting: false,
      },
      inboxAttention: {
        headSha: HEAD,
        observedAt: T0,
        validUntil: new Date(T0_MS + 2 * INTERVAL).toISOString(),
        complete: true,
        reasons: [
          {
            kind: 'review',
            key: 'r1',
            state: 'waiting',
            evidence: 'rerequested',
          },
        ],
      },
    };
    await writePrWatchState(watchDir, IDENTITY, state);
    const view = vi.fn();
    const comments = vi.fn();
    const later = T0_MS + INTERVAL;
    const result = await observeWorkspacePrBindings(
      [BINDING],
      {
        watchDir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewWatchFingerprintsBatch: async () =>
          new Map([[URL, { kind: 'ok' as const, fingerprint: fp }]]),
        viewPullRequest: view,
        viewCommentActivity: comments,
        now: () => later,
      },
      { intervalMs: INTERVAL },
    );
    expect(result).toMatchObject({ observed: 0, failed: 0 });
    expect(view).not.toHaveBeenCalled();
    expect(comments).not.toHaveBeenCalled();
    const read = await readPrWatchState(watchDir, IDENTITY);
    expect(read.kind).toBe('state');
    if (read.kind !== 'state') throw new Error('expected state');
    expect(read.state.inboxAttention).toMatchObject({
      observedAt: new Date(later).toISOString(),
      validUntil: new Date(later + 2 * INTERVAL).toISOString(),
      complete: true,
      reasons: [{ state: 'waiting' }],
    });
    expect(read.state.watchFingerprint?.observedAt).toBe(T0);
  });
});
