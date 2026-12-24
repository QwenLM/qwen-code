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
  const routeDefaults = () => ({
    workspaceRegistry: createWorkspaceRegistry([makeRuntime(tmpDir)]),
    sendBridgeError,
    isAllowedHost: async () => true,
  });
  const mountDecision = (
    app: express.Express,
    overrides: Partial<
      Parameters<typeof registerWorkspaceGitHubPrDecisionRoutes>[1]
    >,
  ) =>
    registerWorkspaceGitHubPrDecisionRoutes(app, {
      ...routeDefaults(),
      ...overrides,
    });
  const mountDiscussion = (
    app: express.Express,
    overrides: Partial<
      Parameters<typeof registerWorkspaceGitHubPrDiscussionRoutes>[1]
    >,
  ) =>
    registerWorkspaceGitHubPrDiscussionRoutes(app, {
      ...routeDefaults(),
      mutate: passthroughMutate,
      ...overrides,
    });
  const okDecision = (overrides: Partial<GitHubPullRequestDecision> = {}) => ({
    kind: 'ok' as const,
    decision: sampleDecision(overrides),
  });
  const getDecision = (
    app: express.Express,
    workspace = 'primary',
    number = 42,
  ) =>
    request(app).get(`/workspaces/${workspace}/github/prs/${number}/decision`);
  const getDiscussion = (
    app: express.Express,
    workspace = 'primary',
    number = 42,
  ) =>
    request(app).get(
      `/workspaces/${workspace}/github/prs/${number}/discussion`,
    );
  it('decision cache serves stale immediately with single-flight background refresh, lets refresh=1 join, honors canCommit, and hard-expires after ttl+stale', async () => {
    expect(WORKSPACE_PR_DECISION_CACHE_STALE_TTL_MS).toBe(300_000);
    let now = 1_000;
    const cache = createWorkspacePrDecisionCache({
      now: () => now,
      ttlMs: 30_000,
    });
    const v1: FetchGitHubPullRequestDecisionResult = okDecision({
      title: 'v1',
    });
    const v2: FetchGitHubPullRequestDecisionResult = okDecision({
      title: 'v2',
    });
    const v3: FetchGitHubPullRequestDecisionResult = okDecision({
      title: 'v3',
    });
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
    now = 40_000;
    const staleA = await cache.getOrLoad('/w', 'o/r', 42, loader);
    const staleB = await cache.getOrLoad('/w', 'o/r', 42, loader);
    expect(staleA.result).toEqual(v1);
    expect(staleA.stale).toBe(true);
    expect(staleB.result).toEqual(v1);
    expect(staleB.stale).toBe(true);
    await Promise.resolve();
    expect(loader).toHaveBeenCalledTimes(2);
    const refreshJoin = cache.getOrLoad('/w', 'o/r', 42, loader, {
      refresh: true,
    });
    expect(loader).toHaveBeenCalledTimes(2);
    now = 41_000;
    resolveBg(v2);
    const joined = await refreshJoin;
    expect(joined.result).toEqual(v2);
    expect(joined.fetchedAt).toBe(41_000);
    now = 41_000 + 30_000 + 300_000;
    const hardExpired = await cache.getOrLoad('/w', 'o/r', 42, loader);
    expect(hardExpired.result).toEqual(v3);
    expect(hardExpired.fetchedAt).toBe(now);
    expect(loader).toHaveBeenCalledTimes(3);
    let allowCommit = true;
    const blockedLoader = vi.fn(async () =>
      okDecision({ title: 'should-not-commit' }),
    );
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
      .mockResolvedValueOnce(okDecision({ title: 'v1' }))
      .mockImplementationOnce(
        () =>
          new Promise<FetchGitHubPullRequestDecisionResult>((resolve) => {
            resolveBg = resolve;
          }),
      );
    const guard = createWorkspaceGenerationGuard();
    const app = express();
    mountDecision(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime(tmpDir, { generationGuard: guard }),
      ]),
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      now: () => now,
    });
    const first = await getDecision(app);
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
    const notMod = await getDecision(app).set(
      'If-None-Match',
      first.headers['etag']!,
    );
    expect(notMod.status).toBe(304);
    expect(notMod.headers['etag']).toBe(first.headers['etag']);
    now = 35_000;
    const stale304 = await getDecision(app).set(
      'If-None-Match',
      first.headers['etag']!,
    );
    expect(stale304.status).toBe(304);
    await vi.waitFor(() =>
      expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(2),
    );
    now = 36_000;
    resolveBg(okDecision({ title: 'v2' }));
    await new Promise((r) => setTimeout(r, 15));
    const refreshed = await getDecision(app).set(
      'If-None-Match',
      first.headers['etag']!,
    );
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
    });
    const app = express();
    app.use(express.json());
    mountDiscussion(app, {
      fetchWorkspaceDiscussion: fetchWorkspaceDiscussion as never,
      cache,
      now: () => now,
    });
    const first = await getDiscussion(app);
    expect(first.status).toBe(200);
    expect(first.headers['etag']).toMatch(/^W\/"pr-[0-9a-f]{24}"$/);
    const notMod = await getDiscussion(app).set(
      'If-None-Match',
      first.headers['etag']!,
    );
    expect(notMod.status).toBe(304);
    expect(fetchWorkspaceDiscussion).toHaveBeenCalledTimes(1);
    now = 40_000;
    const stale = await getDiscussion(app);
    expect(stale.status).toBe(200);
    expect(stale.body.discussion.comments[0].body).toBe('comment v1');
    await vi.waitFor(() => expect(bgSignal).toBeDefined());
    expect(bgSignal!.aborted).toBe(false);
    cache.invalidate(tmpDir, 42);
    expect(bgSignal!.aborted).toBe(true);
    resolveBg(sampleDiscussion('dropped bg'));
    await new Promise((r) => setTimeout(r, 15));
    now = 41_000;
    const afterInvalidate = await getDiscussion(app).set(
      'If-None-Match',
      first.headers['etag']!,
    );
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
    mountDecision(app, {
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
      now: () => now,
    });
    const first = await getDecision(app);
    expect(first.status).toBe(200);
    expect(first.body.decision.headSha).toBe('a'.repeat(40));
    expect(first.body.automationReports).toEqual([{ tag: 'reports-A' }]);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(1);
    now = 40_000;
    const stale = await getDecision(app);
    expect(stale.status).toBe(200);
    expect(stale.body.decision.headSha).toBe('a'.repeat(40));
    expect(stale.body.automationReports).toEqual([{ tag: 'reports-A' }]);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(2),
    );
    const staleWhileRefreshing = await getDecision(app);
    expect(staleWhileRefreshing.status).toBe(200);
    expect(staleWhileRefreshing.body.decision.headSha).toBe('a'.repeat(40));
    expect(staleWhileRefreshing.body.automationReports).toEqual([
      { tag: 'reports-A' },
    ]);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(1);
    now = 41_000;
    resolveBg({ kind: 'ok', decision: decisionB });
    await new Promise((r) => setTimeout(r, 15));
    const refreshed = await getDecision(app);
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
    mountDecision(app, {
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
      now: () => now,
    });
    const first = await getDecision(app);
    expect(first.body.decision.headSha).toBe('a'.repeat(40));
    expect(first.body.automationReports).toEqual([{ tag: 'reports-a' }]);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(1);
    now = 31_000;
    const staleA = await getDecision(app);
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
    now = 62_000;
    const staleB = await getDecision(app);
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
    const staleC = await getDecision(app);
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
    mountDecision(app, {
      workspaceRegistry: registry,
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
      now: () => now,
    });
    const first = await getDecision(app);
    expect(first.status).toBe(200);
    expect(first.body.automationReports).toEqual([{ tag: 'reports-gen1' }]);
    const entry = registry.getEntryByWorkspaceId('primary')!;
    expect(registry.beginReplacement(entry, 'rev-2')).toBe(true);
    registry.activateReplacement(entry, makeRuntime(tmpDir), 'rev-2');
    now += 1_000;
    const second = await getDecision(app);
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
    mountDecision(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime(subA, { workspaceId: 'primary' }),
        makeRuntime(subB, { workspaceId: 'secondary', primary: false }),
      ]),
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
      now: () => now,
    });
    const first = await getDecision(app);
    expect(first.status).toBe(200);
    expect(first.body.automationReports).toEqual([{ tag: 'reports-A' }]);
    expect(fetchAutomationReports).toHaveBeenCalledTimes(1);
    now = 40_000;
    const staleA = await getDecision(app);
    expect(staleA.status).toBe(200);
    expect(staleA.body.automationReports).toEqual([{ tag: 'reports-A' }]);
    const staleB = await getDecision(app, 'secondary');
    expect(staleB.status).toBe(200);
    expect(staleB.body.decision.headSha).toBe('a'.repeat(40));
    expect(staleB.body.automationReports).toBeUndefined();
    expect(fetchAutomationReports).toHaveBeenCalledTimes(1);
    resolveBg({ kind: 'ok', decision });
  });
  const replacePrimaryRuntime = (
    registry: ReturnType<typeof createWorkspaceRegistry>,
    revision: string,
  ): void => {
    const entry = registry.getEntryByWorkspaceId('primary')!;
    expect(registry.beginReplacement(entry, revision)).toBe(true);
    registry.activateReplacement(entry, makeRuntime(tmpDir), revision);
  };
  it('does not reuse decision cache entries or in-flight loads from a replaced runtime', async () => {
    let now = 10_000;
    let resolveOld!: (v: FetchGitHubPullRequestDecisionResult) => void;
    const fetchWorkspaceDecision = vi
      .fn()
      .mockResolvedValueOnce(okDecision({ title: 'gen1' }))
      .mockResolvedValueOnce(okDecision({ title: 'gen2' }))
      .mockImplementationOnce(
        () =>
          new Promise<FetchGitHubPullRequestDecisionResult>((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockResolvedValueOnce(okDecision({ number: 43, title: 'gen3' }));
    const registry = createWorkspaceRegistry([makeRuntime(tmpDir)]);
    const app = express();
    mountDecision(app, {
      workspaceRegistry: registry,
      fetchWorkspaceDecision: fetchWorkspaceDecision as never,
      now: () => now,
    });
    const first = await getDecision(app);
    expect(first.status).toBe(200);
    expect(first.body.decision.title).toBe('gen1');
    expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(1);
    replacePrimaryRuntime(registry, 'rev-2');
    now += 1_000;
    const second = await getDecision(app);
    expect(second.status).toBe(200);
    expect(second.body.decision.title).toBe('gen2');
    expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(2);
    const oldPromise = request(app)
      .get('/workspaces/primary/github/prs/43/decision')
      .then((res) => res)
      .catch(() => undefined);
    await vi.waitFor(() =>
      expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(3),
    );
    replacePrimaryRuntime(registry, 'rev-3');
    const freshPromise = request(app)
      .get('/workspaces/primary/github/prs/43/decision')
      .then((res) => res);
    const releaseOld = () =>
      resolveOld(okDecision({ number: 43, title: 'gen2-slow' }));
    try {
      await vi.waitFor(
        () => expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(4),
        { timeout: 2000 },
      );
      releaseOld();
      const fresh = await freshPromise;
      expect(fresh.status).toBe(200);
      expect(fresh.body.decision.title).toBe('gen3');
      expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(4);
    } finally {
      releaseOld();
      await Promise.allSettled([oldPromise, freshPromise]);
    }
  });
  it('does not reuse discussion cache entries or in-flight loads from a replaced runtime', async () => {
    let now = 20_000;
    let resolveOld!: (v: FetchGitHubPullRequestDiscussionResult) => void;
    const fetchWorkspaceDiscussion = vi
      .fn()
      .mockResolvedValueOnce(sampleDiscussion('gen1'))
      .mockResolvedValueOnce(sampleDiscussion('gen2'))
      .mockImplementationOnce(
        () =>
          new Promise<FetchGitHubPullRequestDiscussionResult>((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockResolvedValueOnce(sampleDiscussion('gen3'));
    const registry = createWorkspaceRegistry([makeRuntime(tmpDir)]);
    const app = express();
    app.use(express.json());
    mountDiscussion(app, {
      workspaceRegistry: registry,
      fetchWorkspaceDiscussion: fetchWorkspaceDiscussion as never,
      now: () => now,
    });
    const first = await getDiscussion(app);
    expect(first.status).toBe(200);
    expect(first.body.discussion.comments[0].body).toBe('gen1');
    expect(fetchWorkspaceDiscussion).toHaveBeenCalledTimes(1);
    replacePrimaryRuntime(registry, 'rev-2');
    now += 1_000;
    const second = await getDiscussion(app);
    expect(second.status).toBe(200);
    expect(second.body.discussion.comments[0].body).toBe('gen2');
    expect(fetchWorkspaceDiscussion).toHaveBeenCalledTimes(2);
    const oldPromise = request(app)
      .get('/workspaces/primary/github/prs/43/discussion')
      .then((res) => res)
      .catch(() => undefined);
    await vi.waitFor(() =>
      expect(fetchWorkspaceDiscussion).toHaveBeenCalledTimes(3),
    );
    replacePrimaryRuntime(registry, 'rev-3');
    const freshPromise = request(app)
      .get('/workspaces/primary/github/prs/43/discussion')
      .then((res) => res);
    const releaseOld = () => resolveOld(sampleDiscussion('gen2-slow'));
    try {
      await vi.waitFor(
        () => expect(fetchWorkspaceDiscussion).toHaveBeenCalledTimes(4),
        { timeout: 2000 },
      );
      releaseOld();
      const fresh = await freshPromise;
      expect(fresh.status).toBe(200);
      expect(fresh.body.discussion.comments[0].body).toBe('gen3');
      expect(fetchWorkspaceDiscussion).toHaveBeenCalledTimes(4);
    } finally {
      releaseOld();
      await Promise.allSettled([oldPromise, freshPromise]);
    }
  });
  it('scopes decision and discussion caches across a remote switch and discards mid-request results', async () => {
    const setRemote = (name: string) =>
      fs.writeFileSync(
        path.join(tmpDir, '.git', 'config'),
        `[remote "origin"]\n\turl = https://github.com/org/${name}.git\n`,
      );
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
    setRemote('a');
    const decision = (name: string, number = 42) =>
      sampleDecision({
        number,
        url: `https://github.com/org/${name}/pull/${number}`,
      });
    const discussion = (name: string, number = 42) => {
      const base = sampleDiscussion() as Extract<
        FetchGitHubPullRequestDiscussionResult,
        { kind: 'ok' }
      >;
      return {
        ...base,
        discussion: {
          ...base.discussion,
          url: `https://github.com/org/${name}/pull/${number}`,
        },
      };
    };
    const fetchDecision = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'ok', decision: decision('a') })
      .mockResolvedValueOnce({ kind: 'ok', decision: decision('b') })
      .mockImplementationOnce(async () => {
        setRemote('b');
        return { kind: 'ok' as const, decision: decision('a', 43) };
      })
      .mockResolvedValueOnce({
        kind: 'ok' as const,
        decision: decision('b', 43),
      });
    const fetchDiscussion = vi
      .fn()
      .mockResolvedValueOnce(discussion('a'))
      .mockResolvedValueOnce(discussion('b'))
      .mockImplementationOnce(async () => {
        setRemote('b');
        return discussion('a', 43);
      })
      .mockResolvedValueOnce(discussion('b', 43));
    const app = express();
    app.use(express.json());
    const registry = createWorkspaceRegistry([makeRuntime(tmpDir)]);
    mountDecision(app, {
      workspaceRegistry: registry,
      fetchWorkspaceDecision: fetchDecision as never,
      now: () => 10_000,
    });
    mountDiscussion(app, {
      workspaceRegistry: registry,
      fetchWorkspaceDiscussion: fetchDiscussion as never,
      now: () => 10_000,
    });
    const d1 = await getDecision(app);
    const q1 = await getDiscussion(app);
    expect(d1.status).toBe(200);
    expect(q1.status).toBe(200);
    setRemote('b');
    const d2 = await getDecision(app).set('If-None-Match', d1.headers['etag']!);
    const q2 = await getDiscussion(app).set(
      'If-None-Match',
      q1.headers['etag']!,
    );
    expect(d2.status).toBe(200);
    expect(JSON.parse(d2.text).decision.url).toBe(
      'https://github.com/org/b/pull/42',
    );
    expect(q2.status).toBe(200);
    expect(JSON.parse(q2.text).discussion.url).toBe(
      'https://github.com/org/b/pull/42',
    );
    setRemote('a');
    const midDecision = await getDecision(app, 'primary', 43);
    expect(midDecision.status).toBe(409);
    expect(midDecision.body.code).toBe('github_repository_changed');
    const decisionB = await getDecision(app, 'primary', 43);
    expect(decisionB.status).toBe(200);
    expect(JSON.parse(decisionB.text).decision.url).toBe(
      'https://github.com/org/b/pull/43',
    );
    expect(fetchDecision).toHaveBeenCalledTimes(4);
    setRemote('a');
    const midDiscussion = await getDiscussion(app, 'primary', 43);
    expect(midDiscussion.status).toBe(502);
    const discussionB = await getDiscussion(app, 'primary', 43);
    expect(discussionB.status).toBe(200);
    expect(JSON.parse(discussionB.text).discussion.url).toBe(
      'https://github.com/org/b/pull/43',
    );
    expect(fetchDiscussion).toHaveBeenCalledTimes(4);
  });
  const writeOrigin = (name: string, extra = '') => {
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.git', 'config'),
      `[remote "origin"]\n\turl = https://github.com/org/${name}.git\n${extra}`,
    );
  };
  const holdReports = () => {
    let release!: (value: unknown) => void;
    const pendingReports = new Promise((resolve) => {
      release = resolve;
    });
    const fetchAutomationReports = vi
      .fn()
      .mockImplementationOnce(() => pendingReports)
      .mockResolvedValue({ reports: [] });
    return { release, fetchAutomationReports };
  };
  it('discards decisions in loader and post-cache report paths after a repository switch', async () => {
    writeOrigin('a');
    const loaderHold = holdReports();
    const fetchDecision = vi
      .fn()
      .mockResolvedValueOnce(
        okDecision({
          url: 'https://github.com/org/a/pull/42',
        }),
      )
      .mockResolvedValueOnce(
        okDecision({
          url: 'https://github.com/org/a/pull/42',
        }),
      )
      .mockResolvedValueOnce(
        okDecision({
          url: 'https://github.com/org/b/pull/42',
        }),
      );
    const app = express();
    app.use(express.json());
    mountDecision(app, {
      fetchWorkspaceDecision: fetchDecision as never,
      fetchAutomationReports: loaderHold.fetchAutomationReports as never,
      now: () => 10_000,
    });
    const pending = getDecision(app).then((res) => res);
    await vi.waitFor(() =>
      expect(loaderHold.fetchAutomationReports).toHaveBeenCalledTimes(1),
    );
    writeOrigin('b');
    loaderHold.release({ reports: [{ tag: 'reports-a' }] });
    const first = await pending;
    expect(first.status).toBe(409);
    expect(first.body.code).toBe('github_repository_changed');
    expect(first.body.decision).toBeUndefined();
    writeOrigin('a');
    const retryA = await getDecision(app);
    expect(retryA.status).toBe(200);
    expect(JSON.parse(retryA.text).decision.url).toBe(
      'https://github.com/org/a/pull/42',
    );
    writeOrigin('b');
    const second = await getDecision(app);
    expect(second.status).toBe(200);
    expect(JSON.parse(second.text).decision.url).toBe(
      'https://github.com/org/b/pull/42',
    );
    expect(fetchDecision).toHaveBeenCalledTimes(3);
    writeOrigin('a');
    const cache = createWorkspacePrDecisionCache({ now: () => 10_000 });
    const fetchCachedDecision = vi
      .fn()
      .mockResolvedValue(
        okDecision({ url: 'https://github.com/org/a/pull/42' }),
      );
    const app1 = express();
    app1.use(express.json());
    mountDecision(app1, {
      cache,
      fetchWorkspaceDecision: fetchCachedDecision as never,
      now: () => 10_000,
    });
    expect((await getDecision(app1)).status).toBe(200);
    const cachedHold = holdReports();
    const app2 = express();
    app2.use(express.json());
    mountDecision(app2, {
      cache,
      fetchWorkspaceDecision: fetchCachedDecision as never,
      fetchAutomationReports: cachedHold.fetchAutomationReports as never,
      now: () => 10_000,
    });
    const pendingCached = getDecision(app2).then((res) => res);
    await vi.waitFor(() =>
      expect(cachedHold.fetchAutomationReports).toHaveBeenCalledTimes(1),
    );
    writeOrigin('b');
    cachedHold.release({ reports: [] });
    const response = await pendingCached;
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('github_repository_changed');
    expect(response.body.decision).toBeUndefined();
    expect(fetchCachedDecision).toHaveBeenCalledTimes(1);
  });
  it('re-validates a hidden-config decision target through gh across report waits', async () => {
    const configPath = path.join(tmpDir, '.git', 'config');
    const hidden = '[include]\n\tpath = extra.inc\n';
    writeOrigin('a', hidden);
    const releases: Array<(value: unknown) => void> = [];
    let reportStarted = 0;
    const fetchAutomationReports = vi.fn(
      () =>
        new Promise((resolve) => {
          reportStarted += 1;
          releases.push(resolve);
        }),
    );
    const fetchDecision = vi.fn(async (_cwd: string, prNumber: number) => ({
      kind: 'ok' as const,
      decision: sampleDecision({
        number: prNumber,
        url: `https://github.com/org/a/pull/${prNumber}`,
      }),
    }));
    let resolveError = false;
    const resolvePullRequestUrl = vi.fn(
      async (_cwd: string, prNumber: number) => {
        if (resolveError) {
          return {
            kind: 'error' as const,
            reason: 'rate_limited' as const,
            message: 'API rate limit exceeded',
          };
        }
        const [, host, repo] = /https:\/\/([^/]+)\/org\/([a-z]+)/.exec(
          fs.readFileSync(configPath, 'utf8'),
        )!;
        return {
          kind: 'ok' as const,
          url: `https://${host}/org/${repo}/pull/${prNumber}`,
          host,
          number: prNumber,
          state: 'open' as const,
        };
      },
    );
    const app = express();
    app.use(express.json());
    mountDecision(app, {
      fetchWorkspaceDecision: fetchDecision as never,
      fetchAutomationReports: fetchAutomationReports as never,
      resolvePullRequestUrl: resolvePullRequestUrl as never,
      now: () => 10_000,
    });
    const requestAndSwitch = async (onHeld: () => void) => {
      const before = reportStarted;
      const pending = getDecision(app).then((res) => res);
      await vi.waitFor(() => expect(reportStarted).toBe(before + 1));
      onHeld();
      releases.shift()!({ reports: [] });
      return pending;
    };
    const unchanged = await requestAndSwitch(() => {});
    expect(unchanged.status).toBe(200);
    expect(JSON.parse(unchanged.text).decision.url).toBe(
      'https://github.com/org/a/pull/42',
    );
    expect(resolvePullRequestUrl).toHaveBeenCalledTimes(1);
    const hiddenSwitch = await requestAndSwitch(() => writeOrigin('b', hidden));
    expect(hiddenSwitch.status).toBe(409);
    expect(hiddenSwitch.body.code).toBe('github_repository_changed');
    expect(hiddenSwitch.body.decision).toBeUndefined();
    expect(resolvePullRequestUrl).toHaveBeenCalledTimes(2);
    writeOrigin('a', hidden);
    const resolvableSwitch = await requestAndSwitch(() => writeOrigin('b'));
    expect(resolvableSwitch.status).toBe(409);
    expect(resolvableSwitch.body.code).toBe('github_repository_changed');
    expect(resolvableSwitch.body.decision).toBeUndefined();
    expect(resolvePullRequestUrl).toHaveBeenCalledTimes(3);
    writeOrigin('a', hidden);
    resolveError = true;
    const rateLimited = await requestAndSwitch(() => {});
    expect(rateLimited.status).toBe(503);
    expect(rateLimited.body.code).toBe('github_rate_limited');
    expect(rateLimited.body.decision).toBeUndefined();
    expect(resolvePullRequestUrl).toHaveBeenCalledTimes(4);
  });
});
