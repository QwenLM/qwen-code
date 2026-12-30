/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readSessionPrs,
  updateSessionPrStates,
  upsertSessionPr,
  type SessionPrActivity,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { writePrWatchState, type PrWatchIdentity } from './pr-watch-store.js';
import {
  refreshBoundSessionPr,
  refreshWorkspaceSessionPrStates,
} from './session-pr-refresh.js';

// The sweep's closing-issues lookup is the one gh call these cases reach;
// it must never reach the developer's real gh credentials.
const githubMocks = vi.hoisted(() => ({
  fetchGitHubPullRequestIssues: vi.fn(),
}));
vi.mock(
  '@qwen-code/qwen-code-core/utils/github-pr-issues.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/github-pr-issues.js')
    >()),
    fetchGitHubPullRequestIssues: githubMocks.fetchGitHubPullRequestIssues,
  }),
);

// Synthetic on purpose: a fixture must never name a session that exists on
// the developer's machine, should a runtime-dir override ever defeat the
// temp-dir isolation below.
const SESSION_ID = '00000000-0000-4000-8000-000000000462';
const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/19877';
const PR_NUMBER = 19877;
const WATCH_IDENTITY: PrWatchIdentity = {
  host: 'github.com',
  repo: 'QwenLM/qwen-code',
  number: PR_NUMBER,
};

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.realpath(
    await fsp.mkdtemp(path.join(os.tmpdir(), prefix)),
  );
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) =>
        fsp.rm(dir, { recursive: true, force: true, maxRetries: 5 }),
      ),
  );
});

describe('refreshBoundSessionPr approvedBy projection', () => {
  it('projects approvedBy/approvedByTotal, preserves them when comment read fails, and clears them on empty observation', async () => {
    const workspaceCwd = await makeTempDir('qwen-ws-approvers-');
    const runtimeBaseDir = await makeTempDir('qwen-runtime-approvers-');
    const watchDir = await makeTempDir('qwen-watch-approvers-');

    const runtime = {
      workspaceId: 'ws-test',
      workspaceCwd,
      primary: true,
      trusted: true,
      sessionRuntimeBaseDir: runtimeBaseDir,
      env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
      bridge: { markSessionCatalogChanged: vi.fn() },
    } as unknown as WorkspaceRuntime;

    const service = createWorkspaceRuntimeSessionService(runtime);
    const prPath = service.getPrSessionPathForArchiveState(
      SESSION_ID,
      'active',
    );
    const chatsDir = path.dirname(prPath);
    await fsp.mkdir(chatsDir, { recursive: true });
    await fsp.writeFile(
      path.join(chatsDir, `${SESSION_ID}.jsonl`),
      `${JSON.stringify({
        uuid: `${SESSION_ID}-user-1`,
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: '2026-12-10T14:50:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hello' }] },
        cwd: workspaceCwd,
      })}\n`,
      'utf8',
    );
    await upsertSessionPr(prPath, {
      number: 19877,
      url: PR_URL,
      state: 'open',
      source: 'create',
    });

    const locks = new PathMutexRegistry();
    let commentMode: 'approvers' | 'failed' | 'empty' = 'approvers';
    let currentTime = Date.parse('2026-12-11T02:00:00.000Z');
    let headSha = 'a'.repeat(40);
    let reviewDecision: 'approved' | 'review_required' = 'approved';

    const runRefresh = () =>
      refreshBoundSessionPr(runtime, SESSION_ID, 19877, {
        onClaimed: () => {},
        now: () => currentTime,
        prWatch: {
          watchDir,
          locks,
          allowedHosts: new Set(['github.com']),
          eventsForHost: () => new Set(),
          viewPullRequest: async () => ({
            kind: 'ok',
            view: {
              url: PR_URL,
              title: 'PR with approvers',
              state: 'open',
              headSha,
              checks: 'passing',
              reviewDecision,
              failingChecks: [],
            },
          }),
          viewCommentActivity: async () => {
            if (commentMode === 'failed') {
              return { kind: 'failed', message: 'rate limited' };
            }
            if (commentMode === 'empty') {
              return {
                kind: 'ok',
                unresolvedReviewThreads: 0,
                approvedBy: [],
              };
            }
            return {
              kind: 'ok',
              unresolvedReviewThreads: 0,
              approvedBy: ['yiliang114', 'u2', 'u3', 'u4', 'u5', 'u6'],
            };
          },
        },
      });

    const first = await runRefresh();
    expect(first.kind).toBe('ok');
    if (first.kind !== 'ok') throw new Error('expected ok');
    expect(first.pr.activity?.approvedBy).toEqual([
      'yiliang114',
      'u2',
      'u3',
      'u4',
      'u5',
    ]);
    expect(first.pr.activity?.approvedByTotal).toBe(6);

    // Failed comment read on a fresh view must preserve previous approvedBy/approvedByTotal.
    commentMode = 'failed';
    currentTime = Date.parse('2026-12-11T02:05:00.000Z');
    headSha = 'b'.repeat(40);
    const second = await runRefresh();
    expect(second.kind).toBe('ok');
    if (second.kind !== 'ok') throw new Error('expected ok');
    expect(second.pr.activity?.headSha).toBe('b'.repeat(40));
    expect(second.pr.activity?.approvedBy).toEqual([
      'yiliang114',
      'u2',
      'u3',
      'u4',
      'u5',
    ]);
    expect(second.pr.activity?.approvedByTotal).toBe(6);

    // Authoritative empty approvedBy clears persisted approvers from the sidecar.
    commentMode = 'empty';
    reviewDecision = 'review_required';
    currentTime = Date.parse('2026-12-11T02:10:00.000Z');
    const third = await runRefresh();
    expect(third.kind).toBe('ok');
    if (third.kind !== 'ok') throw new Error('expected ok');
    // The empty list is the persisted "nobody approved" (see the sweep cases
    // below): it must reach the sidecar as `[]`, not be dropped on the way.
    expect(third.pr.activity?.approvedBy).toEqual([]);
    expect(third.pr.activity?.approvedByTotal).toBeUndefined();
    expect((await readSessionPrs(prPath))?.[0]?.activity?.approvedBy).toEqual(
      [],
    );
  });

  it('preserves sidecar approvedBy/approvedByTotal from watchProjectionForBinding when watchDir is fresh and comment read fails', async () => {
    const workspaceCwd = await makeTempDir('qwen-ws-approvers-fresh-');
    const runtimeBaseDir = await makeTempDir('qwen-runtime-approvers-fresh-');
    const watchDir = await makeTempDir('qwen-watch-approvers-fresh-');

    const runtime = {
      workspaceId: 'ws-test-fresh',
      workspaceCwd,
      primary: true,
      trusted: true,
      sessionRuntimeBaseDir: runtimeBaseDir,
      env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
      bridge: { markSessionCatalogChanged: vi.fn() },
    } as unknown as WorkspaceRuntime;

    const service = createWorkspaceRuntimeSessionService(runtime);
    const prPath = service.getPrSessionPathForArchiveState(
      SESSION_ID,
      'active',
    );
    const chatsDir = path.dirname(prPath);
    await fsp.mkdir(chatsDir, { recursive: true });
    await fsp.writeFile(
      path.join(chatsDir, `${SESSION_ID}.jsonl`),
      `${JSON.stringify({
        uuid: `${SESSION_ID}-user-1`,
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: '2026-12-10T14:50:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hello' }] },
        cwd: workspaceCwd,
      })}\n`,
      'utf8',
    );
    await upsertSessionPr(prPath, {
      number: 19877,
      url: PR_URL,
      state: 'open',
      source: 'create',
    });
    await updateSessionPrStates(
      prPath,
      new Map([
        [
          19877,
          {
            url: PR_URL,
            state: 'open',
            activity: {
              observedAt: '2026-12-11T02:00:00.000Z',
              commentsObservedAt: '2026-12-11T02:00:00.000Z',
              headSha: 'a'.repeat(40),
              reviewDecision: 'approved',
              approvedBy: ['yiliang114', 'u2', 'u3', 'u4', 'u5'],
              approvedByTotal: 6,
            },
          },
        ],
      ]),
    );

    const refreshed = await refreshBoundSessionPr(runtime, SESSION_ID, 19877, {
      onClaimed: () => {},
      now: () => Date.parse('2026-12-11T02:05:00.000Z'),
      prWatch: {
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        eventsForHost: () => new Set(),
        viewPullRequest: async () => ({
          kind: 'ok',
          view: {
            url: PR_URL,
            title: 'PR with fresh watchDir',
            state: 'open',
            headSha: 'b'.repeat(40),
            checks: 'passing',
            reviewDecision: 'approved',
            failingChecks: [],
          },
        }),
        viewCommentActivity: async () => ({
          kind: 'failed',
          message: 'rate limited',
        }),
      },
    });

    expect(refreshed.kind).toBe('ok');
    if (refreshed.kind !== 'ok') throw new Error('expected ok');
    expect(refreshed.pr.activity?.headSha).toBe('b'.repeat(40));
    expect(refreshed.pr.activity?.approvedBy).toEqual([
      'yiliang114',
      'u2',
      'u3',
      'u4',
      'u5',
    ]);
    expect(refreshed.pr.activity?.approvedByTotal).toBe(6);
  });

  it('forwards the committed active-session snapshot to observePrs', async () => {
    const { runtime, watchDir } = await seedSweepTarget('ws-observe-forward');
    const observePrs = vi.fn();
    const refreshed = await refreshBoundSessionPr(
      runtime,
      SESSION_ID,
      PR_NUMBER,
      {
        onClaimed: () => {},
        observePrs,
        now: () => Date.parse('2026-12-11T02:05:00.000Z'),
        prWatch: {
          watchDir,
          locks: new PathMutexRegistry(),
          allowedHosts: new Set(['github.com']),
          eventsForHost: () => new Set(),
          viewPullRequest: async () => ({
            kind: 'ok',
            view: {
              url: PR_URL,
              title: 'PR observe forwarding',
              state: 'open',
              headSha: 'b'.repeat(40),
              checks: 'passing',
              reviewDecision: 'approved',
              failingChecks: [],
            },
          }),
          viewCommentActivity: async () => ({
            kind: 'ok',
            unresolvedReviewThreads: 0,
            approvedBy: [],
          }),
        },
      },
    );
    expect(refreshed.kind).toBe('ok');
    expect(observePrs).toHaveBeenCalledTimes(1);
    expect(observePrs).toHaveBeenCalledWith(
      runtime,
      SESSION_ID,
      expect.arrayContaining([
        expect.objectContaining({ number: PR_NUMBER, url: PR_URL }),
      ]),
    );
  });
});

async function seedSweepTarget(
  workspaceId: string,
): Promise<{ runtime: WorkspaceRuntime; watchDir: string; prPath: string }> {
  const workspaceCwd = await makeTempDir('qwen-ws-sweep-approvers-');
  const runtimeBaseDir = await makeTempDir('qwen-runtime-sweep-approvers-');
  const watchDir = await makeTempDir('qwen-watch-sweep-approvers-');
  const runtime = {
    workspaceId,
    workspaceCwd,
    primary: true,
    trusted: true,
    sessionRuntimeBaseDir: runtimeBaseDir,
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
    bridge: { markSessionCatalogChanged: vi.fn() },
  } as unknown as WorkspaceRuntime;
  const service = createWorkspaceRuntimeSessionService(runtime);
  const prPath = service.getPrSessionPathForArchiveState(SESSION_ID, 'active');
  const chatsDir = path.dirname(prPath);
  await fsp.mkdir(chatsDir, { recursive: true });
  await fsp.writeFile(
    path.join(chatsDir, `${SESSION_ID}.jsonl`),
    `${JSON.stringify({
      uuid: `${SESSION_ID}-user-1`,
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-12-10T14:50:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hello' }] },
      cwd: workspaceCwd,
    })}\n`,
    'utf8',
  );
  await upsertSessionPr(prPath, {
    number: PR_NUMBER,
    url: PR_URL,
    state: 'open',
    source: 'create',
  });
  await updateSessionPrStates(
    prPath,
    new Map([
      [
        PR_NUMBER,
        {
          url: PR_URL,
          state: 'open',
          activity: {
            observedAt: '2026-12-11T02:00:00.000Z',
            commentsObservedAt: '2026-12-11T02:00:00.000Z',
            headSha: 'a'.repeat(40),
            reviewDecision: 'approved',
            approvedBy: ['yiliang114', 'u2'],
            approvedByTotal: 3,
          },
        },
      ],
    ]),
  );
  return { runtime, watchDir, prPath };
}

describe('refreshWorkspaceSessionPrStates approvedBy projection', () => {
  it.each([
    { label: 'a listed PR', listed: true },
    { label: 'an unlisted PR', listed: false },
  ])(
    'keeps the sidecar approvers across a snapshot that never observed comments and clears them on an observed-empty one ($label)',
    async ({ listed }) => {
      const { runtime, watchDir, prPath } = await seedSweepTarget(
        listed ? 'ws-sweep-listed' : 'ws-sweep-unlisted',
      );
      githubMocks.fetchGitHubPullRequestIssues.mockResolvedValue({
        kind: 'ok',
        pullRequests: new Map(),
      });
      const sweep = (now: string) =>
        refreshWorkspaceSessionPrStates(
          runtime,
          async () => ({
            kind: 'ok',
            pullRequests: listed
              ? [
                  {
                    number: PR_NUMBER,
                    title: 'PR with approvers',
                    url: PR_URL,
                    author: 'octocat',
                    headRefName: 'fix/approvers',
                    state: 'open',
                    reviewDecision: null,
                    checks: 'passing',
                    updatedAt: 1_800_000_000,
                  },
                ]
              : [],
          }),
          {
            prWatch: {
              watchDir,
              locks: new PathMutexRegistry(),
              allowedHosts: new Set(['github.com']),
            },
            now: () => Date.parse(now),
          },
        );

      // Written on a fresh watch directory under a failed comment read: the
      // snapshot knows the PR moved but never learned who approved.
      await writePrWatchState(watchDir, WATCH_IDENTITY, {
        pr: WATCH_IDENTITY,
        state: 'open',
        observedAt: '2026-12-11T02:05:00.000Z',
        detailObservedAt: '2026-12-11T02:05:00.000Z',
        headSha: 'b'.repeat(40),
        checks: 'passing',
        reviewDecision: 'approved',
      });
      expect((await sweep('2026-12-11T02:10:00.000Z')).updated).toBe(1);
      const kept = (await readSessionPrs(prPath))?.[0]?.activity;
      expect(kept?.headSha).toBe('b'.repeat(40));
      expect(kept?.approvedBy).toEqual(['yiliang114', 'u2']);
      expect(kept?.approvedByTotal).toBe(3);

      // A later comment read that observed nobody approving persists `[]`:
      // the sweep must clear the sidecar instead of pinning the stale names.
      await writePrWatchState(watchDir, WATCH_IDENTITY, {
        pr: WATCH_IDENTITY,
        state: 'open',
        observedAt: '2026-12-11T02:15:00.000Z',
        detailObservedAt: '2026-12-11T02:15:00.000Z',
        commentsObservedAt: '2026-12-11T02:15:00.000Z',
        headSha: 'c'.repeat(40),
        checks: 'passing',
        reviewDecision: 'review_required',
        approvedBy: [],
      });
      expect((await sweep('2026-12-11T02:20:00.000Z')).updated).toBe(1);
      const cleared = (await readSessionPrs(prPath))?.[0]?.activity;
      expect(cleared?.headSha).toBe('c'.repeat(40));
      expect(cleared?.approvedBy).toEqual([]);
      expect(cleared?.approvedByTotal).toBeUndefined();
    },
  );

  it('projects, preserves across older/unobserved comment reads, and clears changesRequestedBy and unresolvedReviewThreadAuthors', async () => {
    const { runtime, watchDir, prPath } = await seedSweepTarget(
      'ws-sweep-review-attr',
    );
    githubMocks.fetchGitHubPullRequestIssues.mockResolvedValue({
      kind: 'ok',
      pullRequests: new Map(),
    });
    await updateSessionPrStates(
      prPath,
      new Map([
        [
          PR_NUMBER,
          {
            url: PR_URL,
            state: 'open',
            activity: {
              observedAt: '2026-12-21T02:00:00.000Z',
              commentsObservedAt: '2026-12-21T02:00:00.000Z',
              headSha: 'a'.repeat(40),
              checks: 'passing',
              reviewDecision: 'changes_requested',
              changesRequestedBy: ['qwen-code-review-bot'],
              unresolvedReviewThreads: 13,
              unresolvedReviewThreadAuthors: [
                { author: 'qwen-code-review-bot', count: 13 },
              ],
            },
          },
        ],
      ]),
    );

    const sweep = (now: string) =>
      refreshWorkspaceSessionPrStates(
        runtime,
        async () => ({
          kind: 'ok',
          pullRequests: [
            {
              number: PR_NUMBER,
              title: 'PR with review attribution',
              url: PR_URL,
              author: 'octocat',
              headRefName: 'fix/review-attribution',
              state: 'open',
              reviewDecision: null,
              checks: 'passing',
              updatedAt: 1_800_000_000,
            },
          ],
        }),
        {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts: new Set(['github.com']),
          },
          now: () => Date.parse(now),
        },
      );

    // Older comment observation must preserve the sidecar's fresher attribution slice.
    await writePrWatchState(watchDir, WATCH_IDENTITY, {
      pr: WATCH_IDENTITY,
      state: 'open',
      observedAt: '2026-12-21T02:05:00.000Z',
      detailObservedAt: '2026-12-21T02:05:00.000Z',
      commentsObservedAt: '2026-12-21T01:50:00.000Z',
      headSha: 'b'.repeat(40),
      checks: 'passing',
      reviewDecision: 'changes_requested',
      changesRequestedBy: ['stale-reviewer'],
      unresolvedReviewThreads: 1,
      unresolvedReviewThreadAuthors: [{ author: 'stale-author', count: 1 }],
    });
    expect((await sweep('2026-12-21T02:06:00.000Z')).updated).toBe(1);
    const preserved = (await readSessionPrs(prPath))?.[0]?.activity;
    expect(preserved?.headSha).toBe('b'.repeat(40));
    expect(preserved?.commentsObservedAt).toBe('2026-12-21T02:00:00.000Z');
    expect(preserved?.changesRequestedBy).toEqual(['qwen-code-review-bot']);
    expect(preserved?.unresolvedReviewThreads).toBe(13);
    expect(preserved?.unresolvedReviewThreadAuthors).toEqual([
      { author: 'qwen-code-review-bot', count: 13 },
    ]);

    // Strictly newer comment observation clears both when blockers & threads are resolved.
    await writePrWatchState(watchDir, WATCH_IDENTITY, {
      pr: WATCH_IDENTITY,
      state: 'open',
      observedAt: '2026-12-21T02:15:00.000Z',
      detailObservedAt: '2026-12-21T02:15:00.000Z',
      commentsObservedAt: '2026-12-21T02:15:00.000Z',
      headSha: 'c'.repeat(40),
      checks: 'passing',
      reviewDecision: 'approved',
      approvedBy: ['alice'],
      changesRequestedBy: [],
    });
    expect((await sweep('2026-12-21T02:16:00.000Z')).updated).toBe(1);
    const cleared = (await readSessionPrs(prPath))?.[0]?.activity;
    expect(cleared?.changesRequestedBy).toEqual([]);
    expect(cleared?.unresolvedReviewThreads).toBeUndefined();
    expect(cleared?.unresolvedReviewThreadAuthors).toBeUndefined();
  });

  it('lets strictly newer watch comments clear sidecar threads when the refresh comment read fails', async () => {
    const { runtime, watchDir } = await seedBoundRefreshTarget(
      'attr-newer-zero',
      {
        observedAt: '2026-12-21T02:00:00.000Z',
        commentsObservedAt: '2026-12-21T02:00:00.000Z',
        headSha: 'a'.repeat(40),
        checks: 'passing',
        reviewDecision: 'changes_requested',
        changesRequestedBy: ['old-reviewer'],
        unresolvedReviewThreads: 2,
        unresolvedReviewThreadAuthors: [{ author: 'old-alice', count: 2 }],
        unresolvedReviewThreadAuthorsTotal: 3,
      },
    );
    await writePrWatchState(watchDir, WATCH_IDENTITY, {
      pr: WATCH_IDENTITY,
      state: 'open',
      observedAt: '2026-12-21T02:05:00.000Z',
      detailObservedAt: '2026-12-21T02:05:00.000Z',
      headSha: 'c'.repeat(40),
      checks: 'passing',
      reviewDecision: 'approved',
      commentsObservedAt: '2026-12-21T02:05:00.000Z',
      changesRequestedBy: [],
    });
    const refreshed = await runBoundRefreshWithFailedComments(
      runtime,
      watchDir,
      '2026-12-21T02:06:00.000Z',
    );
    expect(refreshed.kind).toBe('ok');
    if (refreshed.kind !== 'ok') throw new Error('expected ok');
    const activity = refreshed.pr.activity;
    expect(activity?.commentsObservedAt).toBe('2026-12-21T02:05:00.000Z');
    expect(activity?.changesRequestedBy).toEqual([]);
    expect(activity?.unresolvedReviewThreads).toBeUndefined();
    expect(activity?.unresolvedReviewThreadAuthors).toBeUndefined();
    expect(activity?.unresolvedReviewThreadAuthorsTotal).toBeUndefined();
  });

  it('restores thread authors at an equal comment stamp only when the unresolved count matches', async () => {
    const sidecarActivity: SessionPrActivity = {
      observedAt: '2026-12-21T02:00:00.000Z',
      commentsObservedAt: '2026-12-21T02:00:00.000Z',
      headSha: 'a'.repeat(40),
      checks: 'passing',
      reviewDecision: 'approved',
      approvedBy: ['approver'],
      approvedByTotal: 6,
      changesRequestedBy: ['qwen-code-review-bot'],
      changesRequestedByTotal: 6,
      unresolvedReviewThreads: 13,
      unresolvedReviewThreadsTruncated: true,
      unresolvedReviewThreadAuthors: [
        { author: 'qwen-code-review-bot', count: 11 },
        { author: 'alice', count: 2 },
      ],
      unresolvedReviewThreadAuthorsTotal: 6,
    };
    const { runtime, watchDir } = await seedBoundRefreshTarget(
      'attr-equal-match',
      sidecarActivity,
    );
    await writePrWatchState(watchDir, WATCH_IDENTITY, {
      pr: WATCH_IDENTITY,
      state: 'open',
      observedAt: '2026-12-21T02:05:00.000Z',
      detailObservedAt: '2026-12-21T02:05:00.000Z',
      headSha: 'c'.repeat(40),
      checks: 'passing',
      reviewDecision: 'approved',
      commentsObservedAt: '2026-12-21T02:00:00.000Z',
      unresolvedReviewThreads: 13,
    });
    const restored = await runBoundRefreshWithFailedComments(
      runtime,
      watchDir,
      '2026-12-21T02:06:00.000Z',
    );
    expect(restored.kind).toBe('ok');
    if (restored.kind !== 'ok') throw new Error('expected ok');
    expect(restored.pr.activity?.unresolvedReviewThreadAuthors).toEqual([
      { author: 'qwen-code-review-bot', count: 11 },
      { author: 'alice', count: 2 },
    ]);
    expect(restored.pr.activity?.unresolvedReviewThreadAuthorsTotal).toBe(6);

    const { runtime: changedRuntime, watchDir: changedWatchDir } =
      await seedBoundRefreshTarget('attr-equal-changed', sidecarActivity);
    await writePrWatchState(changedWatchDir, WATCH_IDENTITY, {
      pr: WATCH_IDENTITY,
      state: 'open',
      observedAt: '2026-12-21T02:05:00.000Z',
      detailObservedAt: '2026-12-21T02:05:00.000Z',
      headSha: 'c'.repeat(40),
      checks: 'passing',
      reviewDecision: 'approved',
      commentsObservedAt: '2026-12-21T02:00:00.000Z',
      unresolvedReviewThreads: 5,
    });
    const dropped = await runBoundRefreshWithFailedComments(
      changedRuntime,
      changedWatchDir,
      '2026-12-21T02:06:00.000Z',
    );
    expect(dropped.kind).toBe('ok');
    if (dropped.kind !== 'ok') throw new Error('expected ok');
    expect(dropped.pr.activity?.unresolvedReviewThreads).toBe(5);
    expect(dropped.pr.activity?.unresolvedReviewThreadAuthors).toBeUndefined();
    expect(
      dropped.pr.activity?.unresolvedReviewThreadAuthorsTotal,
    ).toBeUndefined();
  });
});

async function seedBoundRefreshTarget(
  prefix: string,
  activity: SessionPrActivity,
): Promise<{ runtime: WorkspaceRuntime; watchDir: string }> {
  const workspaceCwd = await makeTempDir(`${prefix}-ws-`);
  const runtimeBaseDir = await makeTempDir(`${prefix}-runtime-`);
  const watchDir = await makeTempDir(`${prefix}-watch-`);
  const runtime = {
    workspaceId: `${prefix}-id`,
    workspaceCwd,
    primary: true,
    trusted: true,
    sessionRuntimeBaseDir: runtimeBaseDir,
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
    bridge: { markSessionCatalogChanged: vi.fn() },
  } as unknown as WorkspaceRuntime;
  const service = createWorkspaceRuntimeSessionService(runtime);
  const prPath = service.getPrSessionPathForArchiveState(SESSION_ID, 'active');
  const chatsDir = path.dirname(prPath);
  await fsp.mkdir(chatsDir, { recursive: true });
  await fsp.writeFile(
    path.join(chatsDir, `${SESSION_ID}.jsonl`),
    `${JSON.stringify({
      uuid: `${SESSION_ID}-user-1`,
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: '2026-12-10T14:50:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hello' }] },
      cwd: workspaceCwd,
    })}\n`,
    'utf8',
  );
  await upsertSessionPr(prPath, {
    number: PR_NUMBER,
    url: PR_URL,
    state: 'open',
    source: 'create',
  });
  await updateSessionPrStates(
    prPath,
    new Map([[PR_NUMBER, { url: PR_URL, state: 'open', activity }]]),
  );
  return { runtime, watchDir };
}

async function runBoundRefreshWithFailedComments(
  runtime: WorkspaceRuntime,
  watchDir: string,
  now: string,
) {
  return refreshBoundSessionPr(runtime, SESSION_ID, PR_NUMBER, {
    onClaimed: () => {},
    now: () => Date.parse(now),
    prWatch: {
      watchDir,
      locks: new PathMutexRegistry(),
      allowedHosts: new Set(['github.com']),
      eventsForHost: () => new Set(),
      viewPullRequest: async () => ({
        kind: 'ok',
        view: {
          url: PR_URL,
          title: 'PR with attribution',
          state: 'open',
          headSha: 'c'.repeat(40),
          checks: 'passing',
          reviewDecision: 'approved',
          failingChecks: [],
        },
      }),
      viewCommentActivity: async () => ({
        kind: 'failed',
        message: 'rate limited',
      }),
    },
  });
}
