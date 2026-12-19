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

function prUrl(n: number): string {
  return `https://github.com/o/r/pull/${n}`;
}

function binding(n: number): SessionPrBindingSummary {
  return {
    sessionId: `sess-${n}`,
    workspaceCwd: '/ws',
    updatedAt: T0,
    prs: [{ number: n, url: prUrl(n), role: 'fix' }],
  };
}

function makeView(
  n: number,
  overrides: Partial<GitHubPullRequestView> = {},
): GitHubPullRequestView {
  return {
    state: 'open',
    title: `PR ${n}`,
    headSha: 'a'.repeat(40),
    checks: 'passing',
    mergeable: 'mergeable',
    failingChecks: [],
    pendingChecks: [],
    url: prUrl(n),
    ...overrides,
  };
}

function makeFingerprint(
  remarks = 'c=1;r=0;t=0',
  overrides: Partial<GitHubPullRequestWatchFingerprint> = {},
): GitHubPullRequestWatchFingerprint {
  return {
    state: 'open',
    headSha: 'a'.repeat(40),
    status: `sha=${'a'.repeat(40)};checks=passing`,
    remarks,
    inFlight: false,
    ...overrides,
  };
}

describe('observeWorkspacePrBindings native-autofix and scope isolation regressions', () => {
  let watchDir: string;
  let locks: PathMutexRegistry;

  beforeEach(async () => {
    watchDir = await mkdtemp(join(tmpdir(), 'pr-watch-native-'));
    locks = new PathMutexRegistry();
  });

  afterEach(async () => {
    await rm(watchDir, { recursive: true, force: true });
  });

  it('forwards persisted comment state to onAutofixObservation when a sibling workspace already updated the shared fingerprint', async () => {
    const url = prUrl(77);
    const nativeKey = 'github.com/o/r#77';
    let latestCommentId = 'C0';
    let remarks = 'c=1;r=0;t=0';
    let unresolved = 0;

    const viewBatch = vi.fn(
      async (_urls: readonly string[]) =>
        new Map([[url, { kind: 'ok' as const, view: makeView(77) }]]),
    );
    const commentBatch = vi.fn(
      async (_urls: readonly string[]) =>
        new Map([
          [
            url,
            {
              kind: 'ok' as const,
              latestComment: {
                id: latestCommentId,
                createdAt: new Date(T0_MS).toISOString(),
              },
              unresolvedReviewThreads: unresolved,
              approvedBy: [],
            },
          ],
        ]),
    );
    const fpBatch = vi.fn(
      async (_urls: readonly string[]) =>
        new Map([
          [url, { kind: 'ok' as const, fingerprint: makeFingerprint(remarks) }],
        ]),
    );

    let clock = T0_MS;
    const nativeObs: PrWatchObservation[] = [];

    // Tick 1: initial baseline in both workspaces.
    await observeWorkspacePrBindings([binding(77)], {
      watchDir,
      locks,
      allowedHosts: new Set(['github.com']),
      viewPullRequestsBatch: viewBatch,
      viewCommentActivitiesBatch: commentBatch,
      viewWatchFingerprintsBatch: fpBatch,
      now: () => clock,
    });

    // Tick 2: a new human comment arrives. Non-native workspace A observes it
    // first, writing the new remarks fingerprint and latestComment C1 into the
    // shared watchDir.
    clock += 60_000;
    latestCommentId = 'C1';
    remarks = 'c=2;r=0;t=1';
    unresolved = 1;
    commentBatch.mockClear();

    const viewedThisTick = new Set<string>();
    await observeWorkspacePrBindings(
      [binding(77)],
      {
        watchDir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequestsBatch: viewBatch,
        viewCommentActivitiesBatch: commentBatch,
        viewWatchFingerprintsBatch: fpBatch,
        now: () => clock,
      },
      { viewedThisTick },
    );
    expect(commentBatch).toHaveBeenCalledTimes(1);
    commentBatch.mockClear();

    // Immediately in the same tick, native workspace B observes PR #77.
    // Its fingerprint matches what workspace A just persisted, so it skips the
    // redundant comment GraphQL query, yet must still forward C1 and
    // unresolvedReviewThreads=1 to onAutofixObservation.
    clock += 1_000;
    await observeWorkspacePrBindings(
      [binding(77)],
      {
        watchDir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequestsBatch: viewBatch,
        viewCommentActivitiesBatch: commentBatch,
        viewWatchFingerprintsBatch: fpBatch,
        nativeKeys: new Set([nativeKey]),
        onAutofixObservation: async (_u, obs) => {
          nativeObs.push(obs);
        },
        now: () => clock,
      },
      { viewedThisTick },
    );

    expect(commentBatch).not.toHaveBeenCalled();
    expect(nativeObs).toHaveLength(1);
    expect(nativeObs[0]?.latestComment?.id).toBe('C1');
    expect(nativeObs[0]?.unresolvedReviewThreads).toBe(1);
  });

  it('isolates viewFailure backoffs across credential scopes on fingerprint probe and quiet/comment-only paths', async () => {
    const url = prUrl(88);
    const key = 'github.com/o/r#88';
    const viewFailures = new Map<string, PrWatchViewFailureStreak>();
    let clock = T0_MS;

    const okViewBatch = vi.fn(
      async (_urls: readonly string[]) =>
        new Map([[url, { kind: 'ok' as const, view: makeView(88) }]]),
    );
    const okCommentBatch = vi.fn(
      async (_urls: readonly string[]) =>
        new Map([
          [
            url,
            {
              kind: 'ok' as const,
              latestComment: {
                id: 'C0',
                createdAt: new Date(T0_MS).toISOString(),
              },
              unresolvedReviewThreads: 0,
              approvedBy: [],
            },
          ],
        ]),
    );
    let fpRemarks = 'c=1;r=0;t=0';
    const okFpBatch = vi.fn(
      async (_urls: readonly string[]) =>
        new Map([
          [
            url,
            { kind: 'ok' as const, fingerprint: makeFingerprint(fpRemarks) },
          ],
        ]),
    );

    // Baseline under healthy token B so fingerprint fast path is active.
    await observeWorkspacePrBindings([binding(88)], {
      watchDir,
      locks,
      env: { GH_TOKEN: 'token-b' },
      allowedHosts: new Set(['github.com']),
      viewPullRequestsBatch: okViewBatch,
      viewCommentActivitiesBatch: okCommentBatch,
      viewWatchFingerprintsBatch: okFpBatch,
      viewFailures,
      now: () => clock,
    });

    // Token A fails its view and enters backoff in viewFailures under scope A.
    clock += 60_000;
    const failingViewBatch = vi.fn(
      async (_urls: readonly string[]) =>
        new Map([
          [
            url,
            {
              kind: 'failed' as const,
              reason: 'gh_failed' as const,
              message: 'Could not resolve to a PullRequest',
            },
          ],
        ]),
    );
    await observeWorkspacePrBindings([binding(88)], {
      watchDir,
      locks,
      env: { GH_TOKEN: 'token-a' },
      allowedHosts: new Set(['github.com']),
      viewPullRequestsBatch: failingViewBatch,
      viewFailures,
      now: () => clock,
    });

    const afterAFail = viewFailures.get(key);
    expect(afterAFail?.byScope).toBeDefined();
    const scopeKeysAfterA = Object.keys(afterAFail!.byScope!);
    expect(scopeKeysAfterA).toHaveLength(1);
    const scopeA = scopeKeysAfterA[0]!;
    expect(afterAFail!.byScope![scopeA]!.nextRetryAt).toBeGreaterThan(clock);

    // Token B runs fingerprint probe while token A is still in backoff:
    // 1) Token B must NOT be skipped by token A's nextRetryAt.
    // 2) Token B's quiet hit must NOT erase token A's backoff streak.
    okFpBatch.mockClear();
    await observeWorkspacePrBindings([binding(88)], {
      watchDir,
      locks,
      env: { GH_TOKEN: 'token-b' },
      allowedHosts: new Set(['github.com']),
      viewPullRequestsBatch: okViewBatch,
      viewCommentActivitiesBatch: okCommentBatch,
      viewWatchFingerprintsBatch: okFpBatch,
      viewFailures,
      now: () => clock + 1_000,
    });
    expect(okFpBatch).toHaveBeenCalledTimes(1);
    expect(viewFailures.get(key)?.byScope?.[scopeA]?.count).toBe(1);

    // Token B runs comment-only update: must ALSO preserve token A's streak.
    fpRemarks = 'c=2;r=0;t=0';
    okCommentBatch.mockClear();
    await observeWorkspacePrBindings([binding(88)], {
      watchDir,
      locks,
      env: { GH_TOKEN: 'token-b' },
      allowedHosts: new Set(['github.com']),
      viewPullRequestsBatch: okViewBatch,
      viewCommentActivitiesBatch: okCommentBatch,
      viewWatchFingerprintsBatch: okFpBatch,
      viewFailures,
      now: () => clock + 2_000,
    });
    expect(okCommentBatch).toHaveBeenCalledTimes(1);
    expect(viewFailures.get(key)?.byScope?.[scopeA]?.count).toBe(1);
  });
});
