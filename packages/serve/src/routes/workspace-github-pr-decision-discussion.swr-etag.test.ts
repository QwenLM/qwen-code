/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  FetchGitHubPullRequestDecisionResult,
  GitHubPullRequestDecision,
} from '@qwen-code/qwen-code-core/utils/github-pr-decision.js';
import type { FetchGitHubPullRequestDiscussionResult } from '@qwen-code/qwen-code-core/utils/github-pr-discussion.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  createWorkspacePrDecisionCache,
  registerWorkspaceGitHubPrDecisionRoutes,
  WORKSPACE_PR_DECISION_CACHE_STALE_TTL_MS,
} from './workspace-github-pr-decision.js';
import {
  createWorkspacePrDiscussionCache,
  registerWorkspaceGitHubPrDiscussionRoutes,
  WORKSPACE_PR_DISCUSSION_CACHE_STALE_TTL_MS,
} from './workspace-github-pr-discussion.js';

const passthroughMutate = () =>
  ((_req: unknown, _res: unknown, next: () => void) => next()) as never;

function sampleDecision(
  overrides: Partial<GitHubPullRequestDecision> = {},
): GitHubPullRequestDecision {
  return {
    number: 42,
    url: 'https://github.com/QwenLM/qwen-code/pull/42',
    title: 'Initial title',
    bodyExcerpt: 'Body',
    bodyTruncated: false,
    state: 'open',
    isDraft: false,
    isCrossRepository: false,
    author: 'octocat',
    headRefName: 'feat/swr',
    headSha: 'a'.repeat(40),
    baseRefName: 'main',
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-21T00:00:00Z',
    additions: 10,
    deletions: 2,
    changedFiles: 1,
    labels: [],
    mergeable: 'mergeable',
    mergeStateStatus: 'clean',
    reviewDecision: 'approved',
    viewerPermission: 'write',
    allowedMergeMethods: ['merge', 'squash', 'rebase'],
    autoMergeAllowed: false,
    autoMergeRequest: null,
    checks: {
      overall: 'passing',
      totalCount: 1,
      passingCount: 1,
      failingCount: 0,
      pendingCount: 0,
      skippedCount: 0,
      truncated: false,
      items: [],
    },
    approvedBy: ['reviewer'],
    approvedByTotal: 1,
    blockingReviews: [],
    unresolvedReviewThreads: 0,
    recentComments: [],
    ...overrides,
  };
}

function sampleDiscussion(
  commentBody = 'First comment',
): FetchGitHubPullRequestDiscussionResult {
  return {
    kind: 'ok',
    discussion: {
      number: 42,
      url: 'https://github.com/QwenLM/qwen-code/pull/42',
      title: 'Initial title',
      author: 'octocat',
      body: 'Body',
      commentsHasMore: false,
      commentsTotalCount: 1,
      reviewThreads: [],
      comments: [
        {
          id: 'IC_1',
          kind: 'issue_comment',
          author: 'octocat',
          authorAssociation: 'MEMBER',
          body: commentBody,
          bodyTruncated: false,
          createdAt: '2026-12-20T00:00:00Z',
          updatedAt: '2026-12-20T00:00:00Z',
          url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-1',
        },
      ],
    },
  };
}

function makeRuntime(
  workspaceCwd: string,
  options: {
    generationGuard?: ReturnType<typeof createWorkspaceGenerationGuard>;
    workspaceId?: string;
    primary?: boolean;
    trusted?: boolean;
  } = {},
): WorkspaceRuntime {
  return {
    workspaceId: options.workspaceId ?? 'primary',
    workspaceCwd,
    primary: options.primary ?? true,
    trusted: options.trusted ?? true,
    generationGuard: options.generationGuard,
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
    bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}

describe('decision & discussion SWR caches + weak ETag / 304 routes', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-pr-swr-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('decision cache serves stale immediately with single-flight background refresh, lets refresh=1 join, honors canCommit, and hard-expires after ttl+stale', async () => {
    expect(WORKSPACE_PR_DECISION_CACHE_STALE_TTL_MS).toBe(300_000);
    let now = 1_000;
    const cache = createWorkspacePrDecisionCache({
      now: () => now,
      ttlMs: 30_000,
      staleTtlMs: 300_000,
    });

    const v1: FetchGitHubPullRequestDecisionResult = {
      kind: 'ok',
      decision: sampleDecision({ title: 'v1' }),
    };
    const v2: FetchGitHubPullRequestDecisionResult = {
      kind: 'ok',
      decision: sampleDecision({ title: 'v2' }),
    };
    const v3: FetchGitHubPullRequestDecisionResult = {
      kind: 'ok',
      decision: sampleDecision({ title: 'v3' }),
    };

    let resolveBg!: (v: FetchGitHubPullRequestDecisionResult) => void;
    const loader = vi
      .fn<() => Promise<FetchGitHubPullRequestDecisionResult>>()
      .mockResolvedValueOnce(v1)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveBg = resolve;
          }),
      )
      .mockResolvedValueOnce(v3);

    const first = await cache.getOrLoad('/w', 'o/r', 42, loader);
    expect(first.fetchedAt).toBe(1_000);

    // Move into stale window (30s..330s): two normal callers immediately get v1
    // while sharing one background refresh.
    now = 40_000;
    const staleA = await cache.getOrLoad('/w', 'o/r', 42, loader);
    const staleB = await cache.getOrLoad('/w', 'o/r', 42, loader);
    expect(staleA.result).toEqual(v1);
    expect(staleA.stale).toBe(true);
    expect(staleB.result).toEqual(v1);
    expect(staleB.stale).toBe(true);
    await Promise.resolve();
    expect(loader).toHaveBeenCalledTimes(2);

    // A concurrent refresh=1 joins the already running background refresh.
    const refreshJoin = cache.getOrLoad('/w', 'o/r', 42, loader, {
      refresh: true,
    });
    expect(loader).toHaveBeenCalledTimes(2);
    now = 41_000;
    resolveBg(v2);
    const joined = await refreshJoin;
    expect(joined.result).toEqual(v2);
    expect(joined.fetchedAt).toBe(41_000);

    // After ttlMs + staleTtlMs, entry hard-expires and loads synchronously.
    now = 41_000 + 30_000 + 300_000;
    const hardExpired = await cache.getOrLoad('/w', 'o/r', 42, loader);
    expect(hardExpired.result).toEqual(v3);
    expect(hardExpired.fetchedAt).toBe(now);
    expect(loader).toHaveBeenCalledTimes(3);

    // canCommit returning false prevents background refresh from overwriting cache.
    let allowCommit = true;
    const blockedLoader = vi.fn(async () => ({
      kind: 'ok' as const,
      decision: sampleDecision({ title: 'should-not-commit' }),
    }));
    now += 40_000;
    allowCommit = false;
    const staleBlocked = await cache.getOrLoad('/w', 'o/r', 42, blockedLoader, {
      canCommit: () => allowCommit,
    });
    expect(staleBlocked.result).toEqual(v3);
    expect(blockedLoader).not.toHaveBeenCalled();
  });

  it('decision route outputs weak ETag, returns 304 on If-None-Match, performs SWR refresh, and forwards isResolvedHostAllowed', async () => {
    let now = 2_000;
    let resolveBg!: (v: FetchGitHubPullRequestDecisionResult) => void;
    const fetchWorkspaceDecision = vi
      .fn()
      .mockResolvedValueOnce({
        kind: 'ok' as const,
        decision: sampleDecision({ title: 'v1' }),
      })
      .mockImplementationOnce(
        () =>
          new Promise<FetchGitHubPullRequestDecisionResult>((resolve) => {
            resolveBg = resolve;
          }),
      );

    const guard = createWorkspaceGenerationGuard();
    const app = express();
    registerWorkspaceGitHubPrDecisionRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime(tmpDir, { generationGuard: guard }),
      ]),
      sendBridgeError,
      isAllowedHost: async () => true,
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      cacheTtlMs: 30_000,
      cacheStaleTtlMs: 300_000,
      now: () => now,
    });

    const first = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(first.status).toBe(200);
    expect(first.headers['etag']).toMatch(/^W\/"pr-[0-9a-f]{24}"$/);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(fetchWorkspaceDecision).toHaveBeenCalledWith(
      tmpDir,
      42,
      expect.objectContaining({
        isResolvedHostAllowed: expect.any(Function),
      }),
    );

    const notMod = await request(app)
      .get('/workspaces/primary/github/prs/42/decision')
      .set('If-None-Match', first.headers['etag']!);
    expect(notMod.status).toBe(304);
    expect(notMod.headers['etag']).toBe(first.headers['etag']);

    // Stale hit returns 304 immediately when ETag matches and kicks off bg refresh.
    now = 35_000;
    const stale304 = await request(app)
      .get('/workspaces/primary/github/prs/42/decision')
      .set('If-None-Match', first.headers['etag']!);
    expect(stale304.status).toBe(304);
    await vi.waitFor(() =>
      expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(2),
    );

    now = 36_000;
    resolveBg({
      kind: 'ok',
      decision: sampleDecision({ title: 'v2' }),
    });
    await new Promise((r) => setTimeout(r, 15));

    const refreshed = await request(app)
      .get('/workspaces/primary/github/prs/42/decision')
      .set('If-None-Match', first.headers['etag']!);
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.decision.title).toBe('v2');
    expect(refreshed.headers['etag']).not.toBe(first.headers['etag']);
  });

  it('discussion cache & route support SWR, weak ETag / 304, refresh=1, and invalidate aborts background load', async () => {
    expect(WORKSPACE_PR_DISCUSSION_CACHE_STALE_TTL_MS).toBe(300_000);
    let now = 5_000;
    let bgSignal: AbortSignal | undefined;
    let resolveBg!: (v: FetchGitHubPullRequestDiscussionResult) => void;
    const fetchWorkspaceDiscussion = vi
      .fn()
      .mockResolvedValueOnce(sampleDiscussion('comment v1'))
      .mockImplementationOnce((_cwd, _n, opts) => {
        bgSignal = opts?.signal;
        return new Promise<FetchGitHubPullRequestDiscussionResult>(
          (resolve) => {
            resolveBg = resolve;
          },
        );
      })
      .mockResolvedValueOnce(sampleDiscussion('comment v2'));

    const cache = createWorkspacePrDiscussionCache({
      now: () => now,
      ttlMs: 30_000,
      staleTtlMs: 300_000,
    });
    const app = express();
    app.use(express.json());
    registerWorkspaceGitHubPrDiscussionRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([makeRuntime(tmpDir)]),
      sendBridgeError,
      mutate: passthroughMutate,
      isAllowedHost: async () => true,
      fetchWorkspaceDiscussion: fetchWorkspaceDiscussion as never,
      cache,
      now: () => now,
    });

    const first = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion',
    );
    expect(first.status).toBe(200);
    expect(first.headers['etag']).toMatch(/^W\/"pr-[0-9a-f]{24}"$/);

    const notMod = await request(app)
      .get('/workspaces/primary/github/prs/42/discussion')
      .set('If-None-Match', first.headers['etag']!);
    expect(notMod.status).toBe(304);
    expect(fetchWorkspaceDiscussion).toHaveBeenCalledTimes(1);

    // Trigger SWR background refresh, then invalidate -> background signal aborts.
    now = 40_000;
    const stale = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion',
    );
    expect(stale.status).toBe(200);
    expect(stale.body.discussion.comments[0].body).toBe('comment v1');
    await vi.waitFor(() => expect(bgSignal).toBeDefined());
    expect(bgSignal!.aborted).toBe(false);

    cache.invalidate(tmpDir, 42);
    expect(bgSignal!.aborted).toBe(true);
    resolveBg(sampleDiscussion('dropped bg'));
    await new Promise((r) => setTimeout(r, 15));

    now = 41_000;
    const afterInvalidate = await request(app)
      .get('/workspaces/primary/github/prs/42/discussion')
      .set('If-None-Match', first.headers['etag']!);
    expect(afterInvalidate.status).toBe(200);
    expect(afterInvalidate.body.discussion.comments[0].body).toBe('comment v2');
    expect(afterInvalidate.headers['etag']).not.toBe(first.headers['etag']);
  });

  it('serves automation reports matching the stale decision snapshot, not a newer remote head', async () => {
    let now = 1_000;
    let resolveBg!: (v: FetchGitHubPullRequestDecisionResult) => void;
    const decisionA = sampleDecision({
      title: 'A',
      headSha: 'a'.repeat(40),
    });
    const decisionB = sampleDecision({
      title: 'B',
      headSha: 'b'.repeat(40),
    });
    const fetchWorkspaceDecision = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'ok' as const, decision: decisionA })
      .mockImplementationOnce(
        () =>
          new Promise<FetchGitHubPullRequestDecisionResult>((resolve) => {
            resolveBg = resolve;
          }),
      )
      .mockResolvedValue({ kind: 'ok' as const, decision: decisionB });
    const fetchAutomationReports = vi
      .fn()
      .mockResolvedValueOnce({ reports: [{ tag: 'reports-A' }] })
      .mockResolvedValue({ reports: [{ tag: 'reports-B' }] });

    const app = express();
    registerWorkspaceGitHubPrDecisionRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([makeRuntime(tmpDir)]),
      sendBridgeError,
      isAllowedHost: async () => true,
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
      cacheTtlMs: 30_000,
      cacheStaleTtlMs: 300_000,
      now: () => now,
    });

    const first = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(first.status).toBe(200);
    expect(first.body.decision.headSha).toBe('a'.repeat(40));
    expect(first.body.automationReports).toEqual([{ tag: 'reports-A' }]);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(1);

    // Enter the stale window while the remote head has already moved to B.
    now = 40_000;
    const stale = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(stale.status).toBe(200);
    expect(stale.body.decision.headSha).toBe('a'.repeat(40));
    // The stale decision must carry the reports fetched for that same snapshot,
    // never a fresh query against the newer head.
    expect(stale.body.automationReports).toEqual([{ tag: 'reports-A' }]);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(2),
    );

    // A second stale request joins the in-flight background refresh and must
    // still be marked stale so it cannot fetch reports for the newer head.
    const staleWhileRefreshing = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(staleWhileRefreshing.status).toBe(200);
    expect(staleWhileRefreshing.body.decision.headSha).toBe('a'.repeat(40));
    expect(staleWhileRefreshing.body.automationReports).toEqual([
      { tag: 'reports-A' },
    ]);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(1);

    now = 41_000;
    resolveBg({ kind: 'ok', decision: decisionB });
    await new Promise((r) => setTimeout(r, 15));
    const refreshed = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.decision.headSha).toBe('b'.repeat(40));
    expect(refreshed.body.automationReports).toEqual([{ tag: 'reports-B' }]);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(2);
  });

  it('keeps automation reports on consecutive stale reads after background refresh', async () => {
    let now = 1_000;
    const decisionA = sampleDecision({
      title: 'A',
      headSha: 'a'.repeat(40),
    });
    const decisionB = sampleDecision({
      title: 'B',
      headSha: 'b'.repeat(40),
    });
    const decisionC = sampleDecision({
      title: 'C',
      headSha: 'c'.repeat(40),
    });
    let resolveBgB!: (value: FetchGitHubPullRequestDecisionResult) => void;
    let resolveBgC!: (value: FetchGitHubPullRequestDecisionResult) => void;
    const fetchWorkspaceDecision = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'ok' as const, decision: decisionA })
      .mockImplementationOnce(
        () =>
          new Promise<FetchGitHubPullRequestDecisionResult>((resolve) => {
            resolveBgB = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<FetchGitHubPullRequestDecisionResult>((resolve) => {
            resolveBgC = resolve;
          }),
      )
      .mockResolvedValue({ kind: 'ok' as const, decision: decisionC });
    const fetchAutomationReports = vi.fn(async (decision: unknown) => {
      const headSha = (decision as { headSha?: string }).headSha ?? '';
      return { reports: [{ tag: `reports-${headSha[0]}` }] };
    });

    const app = express();
    registerWorkspaceGitHubPrDecisionRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([makeRuntime(tmpDir)]),
      sendBridgeError,
      isAllowedHost: async () => true,
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
      cacheTtlMs: 30_000,
      cacheStaleTtlMs: 300_000,
      now: () => now,
    });

    const first = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(first.body.decision.headSha).toBe('a'.repeat(40));
    expect(first.body.automationReports).toEqual([{ tag: 'reports-a' }]);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(1);

    now = 31_000;
    const staleA = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(staleA.body.decision.headSha).toBe('a'.repeat(40));
    expect(staleA.body.automationReports).toEqual([{ tag: 'reports-a' }]);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(2),
    );
    resolveBgB({ kind: 'ok', decision: decisionB });
    await vi.waitFor(() =>
      expect(fetchAutomationReports).toHaveBeenCalledTimes(2),
    );
    await new Promise((r) => setTimeout(r, 15));

    // Every periodic read lands in the stale window: the report snapshot for
    // the background-refreshed decision must already be memoized alongside it.
    now = 62_000;
    const staleB = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(staleB.body.decision.headSha).toBe('b'.repeat(40));
    expect(staleB.body.automationReports).toEqual([{ tag: 'reports-b' }]);
    await vi.waitFor(() =>
      expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(3),
    );
    expect(fetchAutomationReports).toHaveBeenCalledTimes(2);
    resolveBgC({ kind: 'ok', decision: decisionC });
    await vi.waitFor(() =>
      expect(fetchAutomationReports).toHaveBeenCalledTimes(3),
    );
    await new Promise((r) => setTimeout(r, 15));

    now = 93_000;
    const staleC = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(staleC.body.decision.headSha).toBe('c'.repeat(40));
    expect(staleC.body.automationReports).toEqual([{ tag: 'reports-c' }]);
  });

  it('does not reuse memoized automation reports across runtime generations', async () => {
    let now = 3_000;
    const decision = sampleDecision({ headSha: 'a'.repeat(40) });
    const fetchWorkspaceDecision = vi
      .fn()
      .mockResolvedValue({ kind: 'ok' as const, decision });
    const fetchAutomationReports = vi
      .fn()
      .mockResolvedValueOnce({ reports: [{ tag: 'reports-gen1' }] })
      .mockResolvedValue({ reports: [{ tag: 'reports-gen2' }] });

    const registry = createWorkspaceRegistry([makeRuntime(tmpDir)]);
    const app = express();
    registerWorkspaceGitHubPrDecisionRoutes(app, {
      workspaceRegistry: registry,
      sendBridgeError,
      isAllowedHost: async () => true,
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
      cacheTtlMs: 30_000,
      cacheStaleTtlMs: 300_000,
      now: () => now,
    });

    const first = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(first.status).toBe(200);
    expect(first.body.automationReports).toEqual([{ tag: 'reports-gen1' }]);

    const entry = registry.getEntryByWorkspaceId('primary')!;
    expect(registry.beginReplacement(entry, 'rev-2')).toBe(true);
    registry.activateReplacement(entry, makeRuntime(tmpDir), 'rev-2');
    now += 1_000;

    const second = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(second.status).toBe(200);
    expect(second.body.decision.headSha).toBe('a'.repeat(40));
    expect(second.body.automationReports).toEqual([{ tag: 'reports-gen2' }]);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(2);
  });

  it('does not share memoized automation reports across sibling workspaces with distinct rules', async () => {
    const repoRoot = path.join(tmpDir, 'repo');
    const subA = path.join(repoRoot, 'a');
    const subB = path.join(repoRoot, 'b');
    fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
    fs.mkdirSync(subA, { recursive: true });
    fs.mkdirSync(subB, { recursive: true });

    let now = 5_000;
    let resolveBg!: (v: FetchGitHubPullRequestDecisionResult) => void;
    const decision = sampleDecision({ headSha: 'a'.repeat(40) });
    const fetchWorkspaceDecision = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'ok' as const, decision })
      .mockImplementationOnce(
        () =>
          new Promise<FetchGitHubPullRequestDecisionResult>((resolve) => {
            resolveBg = resolve;
          }),
      );
    const fetchAutomationReports = vi.fn(
      async (_d: unknown, runtime: WorkspaceRuntime) => ({
        reports: [
          { tag: runtime.workspaceCwd === subA ? 'reports-A' : 'reports-B' },
        ],
      }),
    );

    const app = express();
    registerWorkspaceGitHubPrDecisionRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime(subA, { workspaceId: 'primary' }),
        makeRuntime(subB, { workspaceId: 'secondary', primary: false }),
      ]),
      sendBridgeError,
      isAllowedHost: async () => true,
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
      cacheTtlMs: 30_000,
      cacheStaleTtlMs: 300_000,
      now: () => now,
    });

    const first = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(first.status).toBe(200);
    expect(first.body.automationReports).toEqual([{ tag: 'reports-A' }]);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(1);

    now = 40_000;
    const staleA = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(staleA.status).toBe(200);
    expect(staleA.body.automationReports).toEqual([{ tag: 'reports-A' }]);

    const staleB = await request(app).get(
      '/workspaces/secondary/github/prs/42/decision',
    );
    expect(staleB.status).toBe(200);
    expect(staleB.body.decision.headSha).toBe('a'.repeat(40));
    expect(staleB.body.automationReports).toBeUndefined();
    expect(fetchAutomationReports).toHaveBeenCalledTimes(1);

    resolveBg({ kind: 'ok', decision });
  });

  it('does not start automation report queries after runtime trust is revoked', async () => {
    let resolveDecision!: (value: FetchGitHubPullRequestDecisionResult) => void;
    const fetchWorkspaceDecision = vi.fn(
      () =>
        new Promise<FetchGitHubPullRequestDecisionResult>((resolve) => {
          resolveDecision = resolve;
        }),
    );
    const fetchAutomationReports = vi.fn(async () => ({ reports: [] }));
    const registry = createWorkspaceRegistry([makeRuntime(tmpDir)]);
    const app = express();
    registerWorkspaceGitHubPrDecisionRoutes(app, {
      workspaceRegistry: registry,
      sendBridgeError,
      isAllowedHost: async () => true,
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
    });

    const firstPromise = request(app)
      .get('/workspaces/primary/github/prs/42/decision')
      .then((response) => response);
    await vi.waitFor(() =>
      expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(1),
    );
    const entry = registry.getEntryByWorkspaceId('primary')!;
    expect(registry.beginReplacement(entry, 'rev-2')).toBe(true);
    registry.activateReplacement(
      entry,
      makeRuntime(tmpDir, { trusted: false }),
      'rev-2',
    );
    const blocked = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(blocked.status).toBe(403);

    resolveDecision({
      kind: 'ok',
      decision: sampleDecision({ headSha: 'a'.repeat(40) }),
    });
    await firstPromise;
    await new Promise((r) => setTimeout(r, 15));
    expect(fetchAutomationReports).not.toHaveBeenCalled();
  });

  it('does not start background automation report queries after runtime trust is revoked', async () => {
    let now = 1_000;
    let resolveBg!: (value: FetchGitHubPullRequestDecisionResult) => void;
    const decisionA = sampleDecision({ headSha: 'a'.repeat(40) });
    const fetchWorkspaceDecision = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'ok' as const, decision: decisionA })
      .mockImplementationOnce(
        () =>
          new Promise<FetchGitHubPullRequestDecisionResult>((resolve) => {
            resolveBg = resolve;
          }),
      );
    const fetchAutomationReports = vi.fn(async () => ({
      reports: [{ tag: 'reports-a' }],
    }));
    const registry = createWorkspaceRegistry([makeRuntime(tmpDir)]);
    const app = express();
    registerWorkspaceGitHubPrDecisionRoutes(app, {
      workspaceRegistry: registry,
      sendBridgeError,
      isAllowedHost: async () => true,
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
      cacheTtlMs: 30_000,
      cacheStaleTtlMs: 300_000,
      now: () => now,
    });

    const first = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(first.status).toBe(200);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(1);

    now = 40_000;
    const stale = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(stale.status).toBe(200);
    await vi.waitFor(() =>
      expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(2),
    );
    const entry = registry.getEntryByWorkspaceId('primary')!;
    expect(registry.beginReplacement(entry, 'rev-2')).toBe(true);
    registry.activateReplacement(
      entry,
      makeRuntime(tmpDir, { trusted: false }),
      'rev-2',
    );

    resolveBg({
      kind: 'ok',
      decision: sampleDecision({ headSha: 'b'.repeat(40) }),
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchAutomationReports).toHaveBeenCalledTimes(1);
  });

  it('discards reports fetched for a different head and keeps stale reads clean', async () => {
    let now = 1_000;
    const decisionA = sampleDecision({ headSha: 'a'.repeat(40) });
    const decisionB = sampleDecision({
      headSha: 'b'.repeat(40),
      title: 'B',
    });
    const fetchWorkspaceDecision = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'ok' as const, decision: decisionA })
      .mockResolvedValue({ kind: 'ok' as const, decision: decisionB });
    const fetchAutomationReports = vi
      .fn()
      .mockResolvedValueOnce({
        reports: [{ tag: 'reports-a', currentHeadSha: 'a'.repeat(40) }],
      })
      .mockResolvedValue({
        reports: [{ tag: 'reports-c', currentHeadSha: 'c'.repeat(40) }],
      });
    const app = express();
    registerWorkspaceGitHubPrDecisionRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([makeRuntime(tmpDir)]),
      sendBridgeError,
      isAllowedHost: async () => true,
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
      cacheTtlMs: 30_000,
      cacheStaleTtlMs: 300_000,
      now: () => now,
    });

    const first = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(first.body.automationReports).toEqual([
      { tag: 'reports-a', currentHeadSha: 'a'.repeat(40) },
    ]);

    now = 33_000;
    const staleA = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(staleA.status).toBe(200);
    await vi.waitFor(() =>
      expect(fetchAutomationReports).toHaveBeenCalledTimes(2),
    );
    await new Promise((r) => setTimeout(r, 15));

    const freshB = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(freshB.status).toBe(200);
    expect(freshB.body.decision.headSha).toBe('b'.repeat(40));
    expect(freshB.body.automationReports).toBeUndefined();
    expect(fetchAutomationReports).toHaveBeenCalledTimes(2);

    now = 313_000;
    const staleB = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(staleB.status).toBe(200);
    expect(staleB.body.decision.headSha).toBe('b'.repeat(40));
    expect(staleB.body.automationReports).toBeUndefined();
    await new Promise((r) => setTimeout(r, 15));
  });

  it('does not let an invalidated report query overwrite a refreshed snapshot', async () => {
    const now = 10_000;
    const decisionV1 = sampleDecision({
      headSha: 'a'.repeat(40),
      title: 'V1',
    });
    const decisionV2 = sampleDecision({
      headSha: 'a'.repeat(40),
      title: 'V2',
    });
    let resolveOld!: (value: unknown) => void;
    const oldReport = new Promise((resolve) => {
      resolveOld = resolve;
    });
    const fetchWorkspaceDecision = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'ok' as const, decision: decisionV1 })
      .mockResolvedValue({ kind: 'ok' as const, decision: decisionV2 });
    const fetchAutomationReports = vi
      .fn()
      .mockImplementationOnce(() => oldReport)
      .mockResolvedValue({ reports: [{ tag: 'reports-v2' }] });
    const cache = createWorkspacePrDecisionCache({ now: () => now });
    const app = express();
    registerWorkspaceGitHubPrDecisionRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([makeRuntime(tmpDir)]),
      sendBridgeError,
      isAllowedHost: async () => true,
      cache,
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
    });

    const firstPromise = request(app)
      .get('/workspaces/primary/github/prs/42/decision')
      .then((response) => response);
    await vi.waitFor(() =>
      expect(fetchAutomationReports).toHaveBeenCalledTimes(1),
    );
    cache.invalidate(tmpDir, 42);
    const refreshed = await request(app).get(
      '/workspaces/primary/github/prs/42/decision?refresh=1',
    );
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.decision.title).toBe('V2');
    expect(refreshed.body.automationReports).toEqual([{ tag: 'reports-v2' }]);

    resolveOld({ reports: [{ tag: 'reports-v1' }] });
    await firstPromise;
    await new Promise((r) => setTimeout(r, 15));

    const next = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(next.status).toBe(200);
    expect(next.body.decision.title).toBe('V2');
    expect(next.body.automationReports).toEqual([{ tag: 'reports-v2' }]);
  });

  it('fetches workspace reports for each accepted decision load at the same SHA', async () => {
    const repoRoot = path.join(tmpDir, 'repo');
    const subA = path.join(repoRoot, 'a');
    const subB = path.join(repoRoot, 'b');
    fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
    fs.mkdirSync(subA, { recursive: true });
    fs.mkdirSync(subB, { recursive: true });
    let now = 5_000;
    let rule = 'v1';
    const fetchWorkspaceDecision = vi.fn(async () => ({
      kind: 'ok' as const,
      decision: sampleDecision({ headSha: 'a'.repeat(40) }),
    }));
    const fetchAutomationReports = vi.fn(
      async (_decision: unknown, runtime: WorkspaceRuntime) => ({
        reports: [{ tag: `${rule}-${runtime.workspaceId}` }],
      }),
    );
    const app = express();
    registerWorkspaceGitHubPrDecisionRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime(subA, { workspaceId: 'primary' }),
        makeRuntime(subB, { workspaceId: 'secondary', primary: false }),
      ]),
      sendBridgeError,
      isAllowedHost: async () => true,
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
      cacheTtlMs: 30_000,
      cacheStaleTtlMs: 300_000,
      now: () => now,
    });

    const primary1 = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(primary1.body.automationReports).toEqual([{ tag: 'v1-primary' }]);
    const secondary1 = await request(app).get(
      '/workspaces/secondary/github/prs/42/decision',
    );
    expect(secondary1.body.automationReports).toEqual([
      { tag: 'v1-secondary' },
    ]);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(2);

    now += 24 * 60 * 60 * 1000;
    rule = 'v2';
    const primary2 = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(primary2.body.automationReports).toEqual([{ tag: 'v2-primary' }]);
    const secondary2 = await request(app).get(
      '/workspaces/secondary/github/prs/42/decision',
    );
    expect(secondary2.body.decision.headSha).toBe('a'.repeat(40));
    expect(secondary2.body.automationReports).toEqual([
      { tag: 'v2-secondary' },
    ]);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(4);
  });

  it('uses a fresh report scope after a workspace is removed and re-added', async () => {
    const repoRoot = path.join(tmpDir, 'repo');
    const subB = path.join(repoRoot, 'b');
    fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
    fs.mkdirSync(subB, { recursive: true });
    const now = 5_000;
    let rule = 'v1';
    const fetchWorkspaceDecision = vi.fn(async () => ({
      kind: 'ok' as const,
      decision: sampleDecision({ headSha: 'a'.repeat(40) }),
    }));
    const fetchAutomationReports = vi.fn(
      async (_decision: unknown, runtime: WorkspaceRuntime) => ({
        reports: [{ tag: `${rule}-${runtime.workspaceId}` }],
      }),
    );
    const secondary1 = makeRuntime(subB, {
      workspaceId: 'secondary',
      primary: false,
    });
    const registry = createWorkspaceRegistry([
      makeRuntime(repoRoot, { workspaceId: 'primary' }),
      secondary1,
    ]);
    const app = express();
    registerWorkspaceGitHubPrDecisionRoutes(app, {
      workspaceRegistry: registry,
      sendBridgeError,
      isAllowedHost: async () => true,
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
      cacheTtlMs: 30_000,
      cacheStaleTtlMs: 300_000,
      now: () => now,
    });

    const primary = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(primary.body.automationReports).toEqual([{ tag: 'v1-primary' }]);
    const before = await request(app).get(
      '/workspaces/secondary/github/prs/42/decision',
    );
    expect(before.body.automationReports).toEqual([{ tag: 'v1-secondary' }]);

    expect(registry.beginDrain(secondary1)).toBe(true);
    registry.commitDrain(secondary1);
    registry.completeDrain(secondary1);
    rule = 'v2';
    expect(
      registry.add(
        makeRuntime(subB, { workspaceId: 'secondary', primary: false }),
      ),
    ).toBeUndefined();

    const after = await request(app).get(
      '/workspaces/secondary/github/prs/42/decision',
    );
    expect(after.status).toBe(200);
    expect(after.body.decision.headSha).toBe('a'.repeat(40));
    expect(after.body.automationReports).toEqual([{ tag: 'v2-secondary' }]);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(3);
  });
});
