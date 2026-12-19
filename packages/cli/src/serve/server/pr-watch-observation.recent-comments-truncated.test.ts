/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parseGhPrView,
  type FetchGitHubPullRequestViewResult,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import { lifecyclePrKey } from '../routes/pr-link-lifecycle.js';
import type { SessionPrBindingSummary } from '../routes/session-pr-bindings.js';
import {
  detectPrTransitions,
  observeWorkspacePrBindings,
  type PrWatchObservation,
} from './pr-watch-observation.js';
import {
  readPrWatchState,
  writePrWatchState,
  type PrTransitionType,
  type PrWatchIdentity,
  type PrWatchState,
} from './pr-watch-store.js';

const PR: PrWatchIdentity = {
  host: 'github.com',
  repo: 'acme/app',
  number: 42,
};

const PR_URL = 'https://github.com/acme/app/pull/42';
const HEAD = 'aaa111';

const T1 = '2026-12-17T10:00:00.000Z';
const T2 = '2026-12-17T10:05:00.000Z';
const T3 = '2026-12-17T10:10:00.000Z';

const baselineComment = {
  id: 'IC_1',
  createdAt: '2026-12-17T10:00:00.000Z',
  author: 'alice',
};

const at = (minute: number, second = 0) =>
  `2026-12-17T10:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}.000Z`;

function observation(
  overrides: Partial<PrWatchObservation> = {},
): PrWatchObservation {
  return {
    state: 'open',
    title: 'PR',
    headSha: HEAD,
    checks: 'passing',
    mergeable: 'mergeable',
    reviewDecision: 'review_required',
    unresolvedReviewThreads: 0,
    latestComment: null,
    ...overrides,
  };
}

function binding(): SessionPrBindingSummary {
  return {
    sessionId: 'sess-1',
    workspaceCwd: '/repo',
    updatedAt: T1,
    prs: [{ number: 42, url: PR_URL, state: 'open' }],
  };
}

function view(url: string): FetchGitHubPullRequestViewResult {
  return {
    kind: 'ok',
    view: parseGhPrView(
      JSON.stringify({
        url,
        title: 'PR',
        headRefOid: HEAD,
        mergeable: 'MERGEABLE',
        state: 'OPEN',
        statusCheckRollup: [
          {
            __typename: 'CheckRun',
            workflowName: 'CI',
            name: 'Unit',
            status: 'COMPLETED',
            conclusion: 'SUCCESS',
            detailsUrl: 'https://github.com/acme/app/actions/runs/1/job/2',
          },
        ],
      }),
    ),
  };
}

describe('saturated recent-comment page baseline', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function readState(dir: string): Promise<PrWatchState> {
    const result = await readPrWatchState(dir, PR);
    expect(result.kind).toBe('state');
    if (result.kind !== 'state') throw new Error('expected state');
    return result.state;
  }

  it('keeps the previous latestComment baseline while truncated and recovers the hidden human comment once the window clears', () => {
    const events = new Set<PrTransitionType>(['new_comment']);
    const baseline = detectPrTransitions(
      PR,
      undefined,
      observation({ latestComment: baselineComment }),
      T1,
      events,
    ).state;

    const noise = Array.from({ length: 50 }, (_, index) => ({
      id: `IC_noise_${index + 1}`,
      createdAt: `2026-12-17T10:0${Math.floor((index + 1) / 10)}:${String((index + 1) % 10).padStart(2, '0')}.000Z`,
      author: 'github-actions[bot]',
    }));
    const hiddenHuman = {
      id: 'IC_human',
      createdAt: '2026-12-17T10:03:00.000Z',
      author: 'reviewer-bob',
    };
    const truncated = detectPrTransitions(
      PR,
      baseline,
      observation({
        latestComment: noise.at(-1) ?? null,
        recentComments: noise,
        recentCommentsTruncated: true,
      }),
      T2,
      events,
    );
    expect(truncated.transitions).toEqual([]);
    expect(truncated.state.latestComment?.id).toBe('IC_1');
    expect(truncated.state.recentCommentsTruncated).toBe(true);

    const recovered = detectPrTransitions(
      PR,
      truncated.state,
      observation({
        latestComment: noise.at(-1) ?? null,
        recentComments: [baselineComment, hiddenHuman, ...noise.slice(0, 2)],
      }),
      T3,
      events,
    );
    expect(recovered.transitions).toHaveLength(1);
    expect(recovered.transitions[0]).toMatchObject({
      type: 'new_comment',
      sender: 'reviewer-bob',
      commentId: 'IC_human',
    });
    expect(recovered.state.latestComment?.id).toBe(noise.at(-1)?.id);
    expect(recovered.state.recentCommentsTruncated).toBeUndefined();
  });

  it('adopts the newest comment as the cold-start baseline when the first observation is saturated', () => {
    const events = new Set<PrTransitionType>(['new_comment']);
    const oldHuman = {
      id: 'IC_old_human',
      createdAt: at(2),
      author: 'reviewer-ann',
    };
    const noise = Array.from({ length: 49 }, (_, index) => ({
      id: `IC_noise_${index + 1}`,
      createdAt: at(3, index),
      author: 'github-actions[bot]',
    }));
    const saturatedPage = [oldHuman, ...noise];
    const newestNoise = noise.at(-1)!;

    const first = detectPrTransitions(
      PR,
      undefined,
      observation({
        latestComment: newestNoise,
        recentComments: saturatedPage,
        recentCommentsTruncated: true,
      }),
      T1,
      events,
    );
    expect(first.transitions).toEqual([]);
    expect(first.state.latestComment?.id).toBe(newestNoise.id);
    expect(first.state.recentCommentsTruncated).toBe(true);

    const second = detectPrTransitions(
      PR,
      first.state,
      observation({
        latestComment: newestNoise,
        recentComments: saturatedPage,
        recentCommentsTruncated: true,
      }),
      T2,
      events,
    );
    expect(second.transitions).toEqual([]);
    expect(second.state.latestComment?.id).toBe(newestNoise.id);

    const newHuman = {
      id: 'IC_new_human',
      createdAt: at(6),
      author: 'reviewer-bob',
    };
    const cleared = detectPrTransitions(
      PR,
      second.state,
      observation({
        latestComment: newHuman,
        recentComments: [...saturatedPage, newHuman],
      }),
      T3,
      events,
    );
    expect(cleared.transitions).toHaveLength(1);
    expect(cleared.transitions[0]).toMatchObject({
      type: 'new_comment',
      sender: 'reviewer-bob',
      commentId: 'IC_new_human',
    });
    expect(cleared.state.latestComment?.id).toBe('IC_new_human');
    expect(cleared.state.recentCommentsTruncated).toBeUndefined();
  });

  it('fires a visible human comment once while saturated and suppresses repeats under the frozen baseline', () => {
    const events = new Set<PrTransitionType>(['new_comment']);
    const baseline = detectPrTransitions(
      PR,
      undefined,
      observation({ latestComment: baselineComment }),
      T1,
      events,
    ).state;
    const visibleHuman = {
      id: 'IC_visible_human',
      createdAt: at(4),
      author: 'reviewer-bob',
    };
    const noise = [
      { id: 'IC_noise_1', createdAt: at(5), author: 'github-actions[bot]' },
      { id: 'IC_noise_2', createdAt: at(6), author: 'github-actions[bot]' },
    ];
    const truncated = detectPrTransitions(
      PR,
      baseline,
      observation({
        latestComment: noise.at(-1) ?? null,
        recentComments: [baselineComment, visibleHuman, ...noise],
        recentCommentsTruncated: true,
      }),
      T2,
      events,
    );
    expect(truncated.transitions).toHaveLength(1);
    expect(truncated.transitions[0]).toMatchObject({
      type: 'new_comment',
      sender: 'reviewer-bob',
      commentId: 'IC_visible_human',
    });
    expect(truncated.state.latestComment?.id).toBe('IC_1');
    expect(truncated.state.recentCommentsTruncated).toBe(true);
    const key = truncated.transitions[0]!.key;

    const repeat = detectPrTransitions(
      PR,
      {
        ...truncated.state,
        pending: undefined,
        delivered: [key],
      },
      observation({
        latestComment: noise.at(-1) ?? null,
        recentComments: [baselineComment, visibleHuman, ...noise],
        recentCommentsTruncated: true,
      }),
      T3,
      events,
    );
    expect(repeat.transitions).toEqual([]);
    expect(repeat.state.latestComment?.id).toBe('IC_1');
    expect(repeat.state.recentCommentsTruncated).toBe(true);
  });

  it('treats view observations as unstable across a saturated sample without a visible comment change', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pr-watch-truncated-view-'));
    tempDirs.push(dir);
    const apply = vi.fn(async () => {});
    const comment = {
      id: 'IC_1',
      createdAt: '2026-12-17T09:50:00.000Z',
      author: 'alice',
    };
    const run = (time: string, truncated: boolean) =>
      observeWorkspacePrBindings([binding()], {
        watchDir: dir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        events: new Set<PrTransitionType>(),
        viewPullRequest: async (url) => view(url),
        viewCommentActivity: async () => ({
          kind: 'ok' as const,
          unresolvedReviewThreads: 0,
          latestComment: comment,
          recentComments: [comment],
          ...(truncated ? { recentCommentsTruncated: true as const } : {}),
        }),
        linked: {
          urls: new Set([PR_URL]),
          keys: new Set([lifecyclePrKey(PR_URL)!]),
          apply,
        },
        now: () => Date.parse(time),
      });

    await run(T1, false);
    expect(apply).toHaveBeenLastCalledWith(
      expect.anything(),
      Date.parse(T1),
      false,
      true,
      Date.parse(T1),
    );

    await run(T2, true);
    expect(apply).toHaveBeenLastCalledWith(
      expect.anything(),
      Date.parse(T2),
      false,
      false,
      Date.parse(T2),
    );
    const saturated = await readState(dir);
    expect(saturated.latestComment?.id).toBe('IC_1');
    expect(saturated.recentCommentsTruncated).toBe(true);
    expect(saturated.commentsChangedAt).toBe(T2);

    await run(T3, false);
    expect(apply).toHaveBeenLastCalledWith(
      expect.anything(),
      Date.parse(T3),
      false,
      false,
      Date.parse(T3),
    );
    const cleared = await readState(dir);
    expect(cleared.latestComment?.id).toBe('IC_1');
    expect(cleared.recentCommentsTruncated).toBeUndefined();
    expect(cleared.commentsChangedAt).toBe(T3);
  });

  it('treats comment-only observations as unstable across a saturated sample on both sides of the transition', async () => {
    const dir = mkdtempSync(
      path.join(os.tmpdir(), 'pr-watch-truncated-comment-only-'),
    );
    tempDirs.push(dir);
    const comment = {
      id: 'IC_1',
      createdAt: '2026-12-17T09:50:00.000Z',
      author: 'alice',
    };
    await writePrWatchState(dir, PR, {
      pr: PR,
      observedAt: T1,
      detailObservedAt: T1,
      commentsObservedAt: T1,
      state: 'open',
      title: 'PR',
      headSha: HEAD,
      checks: 'passing',
      mergeable: 'mergeable',
      reviewDecision: 'review_required',
      latestComment: comment,
      evalState: {
        startedAt: T1,
        headSha: HEAD,
        failedChecks: [],
        passedChecks: ['ci'],
        passed: true,
        conflicting: false,
        checksPending: false,
      },
      watchFingerprint: {
        status: 'status-v1',
        remarks: 'remarks-v1',
        observedAt: T1,
        inFlight: false,
        remarksComplete: true,
      },
    });
    const run = (time: string, remarks: string, truncated: boolean) =>
      observeWorkspacePrBindings([binding()], {
        watchDir: dir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        events: new Set<PrTransitionType>(),
        viewPullRequest: vi.fn(() => {
          throw new Error('detail view must not run on comment-only path');
        }),
        viewWatchFingerprintsBatch: async (urls) =>
          new Map(
            urls.map((url) => [
              url,
              {
                kind: 'ok' as const,
                fingerprint: {
                  state: 'open' as const,
                  headSha: HEAD,
                  status: 'status-v1',
                  remarks,
                  inFlight: false,
                },
              },
            ]),
          ),
        viewCommentActivity: async () => ({
          kind: 'ok' as const,
          unresolvedReviewThreads: 0,
          latestComment: comment,
          recentComments: [comment],
          ...(truncated ? { recentCommentsTruncated: true as const } : {}),
        }),
        now: () => Date.parse(time),
      });

    await run(T2, 'remarks-v2', true);
    const saturated = await readState(dir);
    expect(saturated.latestComment?.id).toBe('IC_1');
    expect(saturated.recentCommentsTruncated).toBe(true);
    expect(saturated.commentsChangedAt).toBe(T2);

    await run(T3, 'remarks-v3', false);
    const cleared = await readState(dir);
    expect(cleared.latestComment?.id).toBe('IC_1');
    expect(cleared.recentCommentsTruncated).toBeUndefined();
    expect(cleared.commentsChangedAt).toBe(T3);
  });
});
