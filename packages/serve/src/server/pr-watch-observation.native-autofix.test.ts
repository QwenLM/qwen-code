/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  GitHubPullRequestView,
  GitHubPullRequestWatchFingerprint,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import type { SessionPrBindingSummary } from '../routes/session-pr-bindings.js';
import {
  observeWorkspacePrBindings,
  type PrWatchObservation,
  type PrWatchViewFailureStreak,
} from './pr-watch-observation.js';

const T0 = '2026-12-19T00:00:00.000Z';
const T0_MS = Date.parse(T0);
const prUrl = (n: number) => `https://github.com/o/r/pull/${n}`;
const binding = (n: number): SessionPrBindingSummary => ({
  sessionId: `sess-${n}`,
  workspaceCwd: '/ws',
  updatedAt: T0,
  prs: [{ number: n, url: prUrl(n), role: 'fix' }],
});
const makeView = (n: number): GitHubPullRequestView => ({
  state: 'open',
  title: `PR ${n}`,
  headSha: 'a'.repeat(40),
  checks: 'passing',
  mergeable: 'mergeable',
  failingChecks: [],
  pendingChecks: [],
  url: prUrl(n),
});
const makeFp = (
  remarks = 'c=1;r=0;t=0',
): GitHubPullRequestWatchFingerprint => ({
  state: 'open',
  headSha: 'a'.repeat(40),
  status: `sha=${'a'.repeat(40)};checks=passing`,
  remarks,
  inFlight: false,
});
const one = <T>(url: string, val: T) => new Map([[url, val]]);

describe('observeWorkspacePrBindings native-autofix and scope isolation', () => {
  let watchDir: string;
  let locks: PathMutexRegistry;

  beforeEach(async () => {
    watchDir = await mkdtemp(join(tmpdir(), 'pr-watch-native-'));
    locks = new PathMutexRegistry();
  });
  afterEach(async () => {
    await rm(watchDir, { recursive: true, force: true });
  });

  it('observes native PRs on unchanged fingerprints, sibling viewedThisTick, and forwards persisted comment state', async () => {
    const url = prUrl(77);
    const nativeKey = 'github.com/o/r#77';
    let commentId = 'C0';
    let remarks = 'c=1;r=0;t=0';
    let unresolved = 0;
    let clock = T0_MS;
    const viewBatch = vi.fn(async () =>
      one(url, { kind: 'ok' as const, view: makeView(77) }),
    );
    const commentBatch = vi.fn(async () =>
      one(url, {
        kind: 'ok' as const,
        latestComment: { id: commentId, createdAt: T0 },
        unresolvedReviewThreads: unresolved,
        approvedBy: [],
      }),
    );
    const fpBatch = vi.fn(async () =>
      one(url, { kind: 'ok' as const, fingerprint: makeFp(remarks) }),
    );
    const nativeObs: PrWatchObservation[] = [];
    const baseDeps = {
      watchDir,
      locks,
      allowedHosts: new Set(['github.com']),
      viewPullRequestsBatch: viewBatch,
      viewCommentActivitiesBatch: commentBatch,
      viewWatchFingerprintsBatch: fpBatch,
      now: () => clock,
    };
    const nativeDeps = {
      ...baseDeps,
      nativeKeys: new Set([nativeKey]),
      onAutofixObservation: async (_u: string, obs: PrWatchObservation) => {
        nativeObs.push(obs);
      },
    };

    await observeWorkspacePrBindings([binding(77)], baseDeps);
    commentBatch.mockClear();
    viewBatch.mockClear();
    fpBatch.mockClear();
    clock += 5 * 60_000;

    await observeWorkspacePrBindings([binding(77)], nativeDeps);
    expect([
      fpBatch.mock.calls.length,
      viewBatch.mock.calls.length,
      commentBatch.mock.calls.length,
    ]).toEqual([1, 1, 0]);
    expect([
      nativeObs.at(-1)?.latestComment?.id,
      nativeObs.at(-1)?.unresolvedReviewThreads,
    ]).toEqual(['C0', 0]);

    clock += 60_000;
    commentId = 'C1';
    remarks = 'c=2;r=0;t=1';
    unresolved = 1;
    const viewedThisTick = new Set<string>();
    await observeWorkspacePrBindings([binding(77)], baseDeps, {
      viewedThisTick,
    });
    expect(commentBatch).toHaveBeenCalledTimes(1);
    commentBatch.mockClear();

    clock += 1_000;
    await observeWorkspacePrBindings([binding(77)], nativeDeps, {
      viewedThisTick,
    });
    expect(commentBatch).not.toHaveBeenCalled();
    expect([
      nativeObs.at(-1)?.latestComment?.id,
      nativeObs.at(-1)?.unresolvedReviewThreads,
    ]).toEqual(['C1', 1]);
  });

  it('isolates viewFailure backoffs across credential scopes on fingerprint probe and quiet/comment-only paths', async () => {
    const url = prUrl(88);
    const key = 'github.com/o/r#88';
    const viewFailures = new Map<string, PrWatchViewFailureStreak>();
    let clock = T0_MS;
    let fpRemarks = 'c=1;r=0;t=0';
    const okView = vi.fn(async () =>
      one(url, { kind: 'ok' as const, view: makeView(88) }),
    );
    const okComment = vi.fn(async () =>
      one(url, {
        kind: 'ok' as const,
        latestComment: { id: 'C0', createdAt: T0 },
        unresolvedReviewThreads: 0,
        approvedBy: [],
      }),
    );
    const okFp = vi.fn(async () =>
      one(url, { kind: 'ok' as const, fingerprint: makeFp(fpRemarks) }),
    );
    const failView = vi.fn(async () =>
      one(url, {
        kind: 'failed' as const,
        reason: 'gh_failed' as const,
        message: 'Could not resolve to a PullRequest',
      }),
    );
    const bDeps = {
      watchDir,
      locks,
      env: { GH_TOKEN: 'token-b' },
      allowedHosts: new Set(['github.com']),
      viewPullRequestsBatch: okView,
      viewCommentActivitiesBatch: okComment,
      viewWatchFingerprintsBatch: okFp,
      viewFailures,
      now: () => clock,
    };

    await observeWorkspacePrBindings([binding(88)], bDeps);
    clock += 60_000;
    await observeWorkspacePrBindings([binding(88)], {
      ...bDeps,
      env: { GH_TOKEN: 'token-a' },
      viewPullRequestsBatch: failView,
      viewWatchFingerprintsBatch: undefined,
      viewCommentActivitiesBatch: undefined,
    });
    const scopeA = Object.keys(viewFailures.get(key)!.byScope!)[0]!;
    expect(
      viewFailures.get(key)!.byScope![scopeA]!.nextRetryAt,
    ).toBeGreaterThan(clock);

    okFp.mockClear();
    clock += 1_000;
    await observeWorkspacePrBindings([binding(88)], bDeps);
    expect([
      okFp.mock.calls.length,
      viewFailures.get(key)?.byScope?.[scopeA]?.count,
    ]).toEqual([1, 1]);

    fpRemarks = 'c=2;r=0;t=0';
    okComment.mockClear();
    clock += 1_000;
    await observeWorkspacePrBindings([binding(88)], bDeps);
    expect([
      okComment.mock.calls.length,
      viewFailures.get(key)?.byScope?.[scopeA]?.count,
    ]).toEqual([1, 1]);
  });
});
