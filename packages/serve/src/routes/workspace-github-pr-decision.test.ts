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
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  WORKSPACE_GITHUB_PR_DECISION_CAPABILITY,
  WORKSPACE_PR_DECISION_CACHE_MAX_ENTRIES,
  WORKSPACE_PR_DECISION_CACHE_TTL_MS,
  createWorkspacePrDecisionCache,
  registerWorkspaceGitHubPrDecisionRoutes,
  type WorkspaceGitHubPrDecisionRouteDeps,
} from './workspace-github-pr-decision.js';

function createRuntimeWithDirs(
  rootDir: string,
  name: string,
  primary: boolean,
  trusted: boolean,
  generationClosed = false,
): WorkspaceRuntime {
  const workspaceCwd = path.join(rootDir, name, 'repo');
  const runtimeBaseDir = path.join(rootDir, name, 'runtime');
  fs.mkdirSync(workspaceCwd, { recursive: true });
  fs.mkdirSync(runtimeBaseDir, { recursive: true });
  const bridge = {
    markSessionCatalogChanged: vi.fn(),
  } as unknown as AcpSessionBridge;
  const generationGuard = createWorkspaceGenerationGuard();
  if (generationClosed) generationGuard.close();
  return {
    workspaceId: name,
    workspaceCwd,
    sessionRuntimeBaseDir: runtimeBaseDir,
    primary,
    trusted,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: { PATH: process.env['PATH'], CUSTOM_WS: name },
    },
    bridge,
    generationGuard,
  } as unknown as WorkspaceRuntime;
}

function sampleDecision(
  overrides: Partial<GitHubPullRequestDecision> = {},
): GitHubPullRequestDecision {
  return {
    viewerPermission: 'write',
    viewerLogin: 'wenshao',
    viewerCanMergeAsAdmin: false,
    number: 42,
    url: 'https://github.com/QwenLM/qwen-code/pull/42',
    title: 'Add PR decision console',
    state: 'open',
    isDraft: false,
    author: 'octocat',
    headSha: 'a'.repeat(40),
    headRefName: 'feat/pr-decision',
    baseRefName: 'main',
    isCrossRepository: false,
    additions: 10,
    deletions: 2,
    changedFiles: 3,
    createdAt: '2026-12-16T00:00:00Z',
    updatedAt: '2026-12-17T00:00:00Z',
    labels: [{ name: 'enhancement', color: '0e8a16' }],
    mergeable: 'mergeable',
    mergeStateStatus: 'clean',
    allowedMergeMethods: ['squash', 'merge'],
    autoMergeAllowed: true,
    autoMergeRequest: null,
    checks: {
      items: [],
      overall: 'passing',
      passingCount: 0,
      failingCount: 0,
      pendingCount: 0,
      skippedCount: 0,
      totalCount: 0,
    },
    reviewDecision: 'review_required',
    approvedBy: [],
    approvedByTotal: 0,
    blockingReviews: [],
    unresolvedReviewThreads: 0,
    recentComments: [],
    ...overrides,
  };
}

function okResult(
  decision: GitHubPullRequestDecision = sampleDecision(),
): FetchGitHubPullRequestDecisionResult {
  return { kind: 'ok', decision };
}

function createApp(options: {
  runtimes: WorkspaceRuntime[];
  fetchWorkspaceDecision?: WorkspaceGitHubPrDecisionRouteDeps['fetchWorkspaceDecision'];
  isAllowedHost?: WorkspaceGitHubPrDecisionRouteDeps['isAllowedHost'];
  fetchAutomationReports?: WorkspaceGitHubPrDecisionRouteDeps['fetchAutomationReports'];
  cache?: WorkspaceGitHubPrDecisionRouteDeps['cache'];
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  now?: () => number;
}) {
  const app = express();
  const fetchWorkspaceDecision = vi.fn(
    options.fetchWorkspaceDecision ??
      (async () => okResult() as FetchGitHubPullRequestDecisionResult),
  );
  registerWorkspaceGitHubPrDecisionRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry(options.runtimes),
    sendBridgeError,
    fetchWorkspaceDecision:
      fetchWorkspaceDecision as unknown as WorkspaceGitHubPrDecisionRouteDeps['fetchWorkspaceDecision'],
    ...(options.isAllowedHost ? { isAllowedHost: options.isAllowedHost } : {}),
    ...(options.fetchAutomationReports
      ? { fetchAutomationReports: options.fetchAutomationReports }
      : {}),
    ...(options.cache ? { cache: options.cache } : {}),
    ...(options.cacheTtlMs !== undefined
      ? { cacheTtlMs: options.cacheTtlMs }
      : {}),
    ...(options.maxCacheEntries !== undefined
      ? { maxCacheEntries: options.maxCacheEntries }
      : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  return { app, fetchWorkspaceDecision };
}

describe('workspace-github-pr-decision cache', () => {
  it('exports capability and default bounds', () => {
    expect(WORKSPACE_GITHUB_PR_DECISION_CAPABILITY).toBe(
      'workspace_github_pr_decision',
    );
    expect(WORKSPACE_PR_DECISION_CACHE_TTL_MS).toBe(30_000);
    expect(WORKSPACE_PR_DECISION_CACHE_MAX_ENTRIES).toBe(64);
  });

  it('caches ok outcomes, expires by TTL, and bypasses with refresh', async () => {
    let now = 1000;
    const cache = createWorkspacePrDecisionCache({
      now: () => now,
      staleTtlMs: 0,
    });
    const loader = vi.fn(async () => okResult());

    const first = await cache.getOrLoad('/not/a/repo', 'o/r', 42, loader);
    expect(first.fetchedAt).toBe(1000);
    expect(cache.get('/not/a/repo', 'o/r', 42)).toEqual(first);
    await cache.getOrLoad('/not/a/repo', 'o/r', 42, loader);
    expect(loader).toHaveBeenCalledTimes(1);

    now = 1000 + 29_999;
    await cache.getOrLoad('/not/a/repo', 'o/r', 42, loader);
    expect(loader).toHaveBeenCalledTimes(1);

    now = 1000 + 30_000;
    const expired = await cache.getOrLoad('/not/a/repo', 'o/r', 42, loader);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(expired.fetchedAt).toBe(31_000);

    const refreshed = await cache.getOrLoad('/not/a/repo', 'o/r', 42, loader, {
      refresh: true,
    });
    expect(loader).toHaveBeenCalledTimes(3);
    expect(refreshed.fetchedAt).toBe(31_000);
  });

  it('does not cache error outcomes', async () => {
    const cache = createWorkspacePrDecisionCache();
    const loader = vi
      .fn<() => Promise<FetchGitHubPullRequestDecisionResult>>()
      .mockResolvedValueOnce({
        kind: 'error',
        reason: 'rate_limited',
        message: 'slow down',
      })
      .mockResolvedValueOnce(okResult());
    const first = await cache.getOrLoad('/x', undefined, 1, loader);
    expect(first.result.kind).toBe('error');
    expect(cache.get('/x', undefined, 1)).toBeUndefined();
    const second = await cache.getOrLoad('/x', undefined, 1, loader);
    expect(second.result.kind).toBe('ok');
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('evicts the least-recently-used entry at maxEntries', async () => {
    const cache = createWorkspacePrDecisionCache({ maxEntries: 2 });
    const loader = vi.fn(async () => okResult());
    await cache.getOrLoad('/root', undefined, 1, loader);
    await cache.getOrLoad('/root', 'o/r', 2, loader);
    await cache.getOrLoad('/root', undefined, 3, loader);
    expect(cache.get('/root', undefined, 1)).toBeUndefined();
    expect(cache.get('/root', 'o/r', 2)).toBeDefined();
    expect(cache.get('/root', undefined, 3)).toBeDefined();

    expect(cache.get('/root', 'o/r', 2)).toBeDefined();
    await cache.getOrLoad('/root', 'o/r', 4, loader);
    expect(cache.get('/root', undefined, 3)).toBeUndefined();
    expect(cache.get('/root', 'o/r', 2)).toBeDefined();
    expect(cache.get('/root', 'o/r', 4)).toBeDefined();
  });

  it('invalidates by workspace and optional PR number without touching siblings', async () => {
    const cache = createWorkspacePrDecisionCache();
    const loader = vi.fn(async () => okResult());
    await cache.getOrLoad('/workspace-a', undefined, 42, loader);
    await cache.getOrLoad('/workspace-a', 'o/r', 42, loader);
    await cache.getOrLoad('/workspace-a', undefined, 43, loader);
    await cache.getOrLoad('/workspace-b', undefined, 42, loader);

    cache.invalidate('/workspace-a', 42);
    expect(cache.get('/workspace-a', undefined, 42)).toBeUndefined();
    expect(cache.get('/workspace-a', 'o/r', 42)).toBeUndefined();
    expect(cache.get('/workspace-a', undefined, 43)).toBeDefined();
    expect(cache.get('/workspace-b', undefined, 42)).toBeDefined();

    cache.invalidate('/workspace-a');
    expect(cache.get('/workspace-a', undefined, 43)).toBeUndefined();
    expect(cache.get('/workspace-b', undefined, 42)).toBeDefined();
  });

  it('coalesces concurrent loads and aborts the loader when the last subscriber leaves', async () => {
    const cache = createWorkspacePrDecisionCache();
    let resolveLoader:
      | ((value: FetchGitHubPullRequestDecisionResult) => void)
      | undefined;
    let loaderSignal: AbortSignal | undefined;
    const loader = vi.fn((signal: AbortSignal) => {
      loaderSignal = signal;
      return new Promise<FetchGitHubPullRequestDecisionResult>((resolve) => {
        resolveLoader = resolve;
      });
    });

    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const pendingA = cache.getOrLoad('/w', undefined, 7, loader, {
      signal: controllerA.signal,
    });
    const pendingB = cache.getOrLoad('/w', undefined, 7, loader, {
      signal: controllerB.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(loader).toHaveBeenCalledTimes(1);

    controllerA.abort();
    const abortedA = await pendingA;
    expect(abortedA.result).toEqual({
      kind: 'error',
      reason: 'failed',
      message: 'The GitHub request was aborted.',
    });
    expect(loaderSignal?.aborted).toBe(false);

    const decision = sampleDecision();
    resolveLoader?.(okResult(decision));
    const outcomeB = await pendingB;
    expect(outcomeB.result).toEqual({ kind: 'ok', decision });
    expect(cache.get('/w', undefined, 7)).toEqual(outcomeB);

    const controllerC = new AbortController();
    const pendingC = cache.getOrLoad('/w', undefined, 8, loader, {
      signal: controllerC.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    controllerC.abort();
    const abortedC = await pendingC;
    expect(abortedC.result.kind).toBe('error');
    expect(loaderSignal?.aborted).toBe(true);

    resolveLoader?.(okResult());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(cache.get('/w', undefined, 8)).toBeUndefined();
  });

  it('lets a non-refresh request join an in-flight refresh instead of reading the stale cache', async () => {
    const cache = createWorkspacePrDecisionCache();
    const initial = vi.fn(async () => okResult());
    await cache.getOrLoad('/w', undefined, 5, initial);

    let resolveRefresh:
      | ((value: FetchGitHubPullRequestDecisionResult) => void)
      | undefined;
    const refreshLoader = vi.fn(
      () =>
        new Promise<FetchGitHubPullRequestDecisionResult>((resolve) => {
          resolveRefresh = resolve;
        }),
    );
    const refresh = cache.getOrLoad('/w', undefined, 5, refreshLoader, {
      refresh: true,
    });
    const joining = cache.getOrLoad('/w', undefined, 5, refreshLoader);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(refreshLoader).toHaveBeenCalledTimes(1);
    const updated = sampleDecision({ title: 'Fresh title' });
    resolveRefresh?.(okResult(updated));
    const [refreshOutcome, joinOutcome] = await Promise.all([refresh, joining]);
    expect(refreshOutcome.result).toEqual({ kind: 'ok', decision: updated });
    expect(joinOutcome.result).toEqual({ kind: 'ok', decision: updated });
    expect(cache.get('/w', undefined, 5)?.result).toEqual({
      kind: 'ok',
      decision: updated,
    });
  });

  it('drops an in-flight entry on invalidation so its result is not cached', async () => {
    const cache = createWorkspacePrDecisionCache();
    let resolveLoader:
      | ((value: FetchGitHubPullRequestDecisionResult) => void)
      | undefined;
    const loader = vi.fn(
      () =>
        new Promise<FetchGitHubPullRequestDecisionResult>((resolve) => {
          resolveLoader = resolve;
        }),
    );
    const pending = cache.getOrLoad('/w', undefined, 9, loader);
    await new Promise((resolve) => setTimeout(resolve, 0));
    cache.invalidate('/w', 9);
    resolveLoader?.(okResult());
    const outcome = await pending;
    expect(outcome.result.kind).toBe('ok');
    expect(cache.get('/w', undefined, 9)).toBeUndefined();
  });

  it('keys cached decisions by resolved scope key', async () => {
    const cache = createWorkspacePrDecisionCache();
    const first = vi.fn(async () => okResult());
    const second = vi.fn(async () => okResult());
    await cache.getOrLoad('/w', undefined, 9, first, { scopeKey: 'repo-a' });
    await cache.getOrLoad('/w', undefined, 9, second, { scopeKey: 'repo-b' });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(cache.get('/w', undefined, 9, 'repo-a')).toBeDefined();
    expect(cache.get('/w', undefined, 9, 'repo-b')).toBeDefined();
  });
});

describe('workspace GitHub PR decision route', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-decision-route-'));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('returns the decision for the selected trusted workspace', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const secondary = createRuntimeWithDirs(tmpRoot, 'secondary', false, true);
    const { app, fetchWorkspaceDecision } = createApp({
      runtimes: [primary, secondary],
    });

    const response = await request(app).get(
      '/workspaces/secondary/github/prs/42/decision',
    );
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.body).toEqual({
      v: 1,
      workspaceCwd: secondary.workspaceCwd,
      fetchedAt: expect.any(Number),
      decision: sampleDecision(),
    });
    expect(fetchWorkspaceDecision).toHaveBeenCalledWith(
      secondary.workspaceCwd,
      42,
      expect.objectContaining({
        env: secondary.env.effectiveEnv,
        signal: expect.any(AbortSignal),
      }),
    );
    const options = fetchWorkspaceDecision.mock.calls[0]?.[2];
    expect(options).not.toHaveProperty('repo');
  });

  it('fails closed for unknown, untrusted, and closed-generation workspaces', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const untrusted = createRuntimeWithDirs(tmpRoot, 'untrusted', false, false);
    const closed = createRuntimeWithDirs(tmpRoot, 'closed', false, true, true);
    const { app, fetchWorkspaceDecision } = createApp({
      runtimes: [primary, untrusted, closed],
    });

    const unknown = await request(app).get(
      '/workspaces/missing/github/prs/42/decision',
    );
    expect(unknown.status).toBe(400);
    expect(unknown.body.code).toBe('workspace_mismatch');

    const denied = await request(app).get(
      '/workspaces/untrusted/github/prs/42/decision',
    );
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('untrusted_workspace');

    const generationClosed = await request(app).get(
      '/workspaces/closed/github/prs/42/decision',
    );
    expect(generationClosed.status).toBe(503);
    expect(generationClosed.body.code).toBe('workspace_runtime_unavailable');
    expect(fetchWorkspaceDecision).not.toHaveBeenCalled();
  });

  it('validates the PR number and rejects a cwd outside the workspace', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
    try {
      const { app, fetchWorkspaceDecision } = createApp({
        runtimes: [primary],
      });
      const invalid = await request(app).get(
        '/workspaces/primary/github/prs/0/decision',
      );
      expect(invalid.status).toBe(400);
      expect(invalid.body.code).toBe('invalid_pr_number');

      const escaped = await request(app)
        .get('/workspaces/primary/github/prs/42/decision')
        .query({ cwd: outside });
      expect(escaped.status).toBe(400);
      expect(escaped.body).toEqual({
        error: 'invalid_cwd',
        message: 'The supplied cwd is invalid or outside the workspace',
      });
      expect(fetchWorkspaceDecision).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('validates and gates repository selectors before calling gh', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const isAllowedHost = vi.fn(async () => false);
    const { app, fetchWorkspaceDecision } = createApp({
      runtimes: [primary],
      isAllowedHost,
    });

    const empty = await request(app)
      .get('/workspaces/primary/github/prs/42/decision')
      .query({ repo: '' });
    expect(empty.status).toBe(400);
    expect(empty.body.errorKind).toBe('parse_error');
    expect(empty.body.code).toBeUndefined();

    const repeated = await request(app).get(
      '/workspaces/primary/github/prs/42/decision?repo=o%2Fr&repo=o%2Fr2',
    );
    expect(repeated.status).toBe(400);
    expect(repeated.body.errorKind).toBe('parse_error');

    const refusedHost = await request(app)
      .get('/workspaces/primary/github/prs/42/decision')
      .query({ repo: 'ghe.example.com:443/Owner/Repo' });
    expect(refusedHost.status).toBe(400);
    expect(refusedHost.body).toEqual({
      errorKind: 'parse_error',
      error: 'pull request host is not configured for this workspace',
      code: 'invalid_pr_reference',
      status: 400,
    });
    expect(isAllowedHost).toHaveBeenCalledWith(
      'ghe.example.com',
      primary.workspaceCwd,
      primary.env.effectiveEnv,
    );
    expect(fetchWorkspaceDecision).not.toHaveBeenCalled();

    isAllowedHost.mockResolvedValue(true);
    const allowed = await request(app)
      .get('/workspaces/primary/github/prs/42/decision')
      .query({ repo: 'ghe.example.com:443/Owner/Repo' });
    expect(allowed.status).toBe(200);
    expect(fetchWorkspaceDecision).toHaveBeenCalledWith(
      primary.workspaceCwd,
      42,
      expect.objectContaining({ repo: 'ghe.example.com/Owner/Repo' }),
    );

    fetchWorkspaceDecision.mockClear();
    isAllowedHost.mockClear();
    const hostless = await request(app)
      .get('/workspaces/primary/github/prs/42/decision')
      .query({ repo: 'Owner/Repo' });
    expect(hostless.status).toBe(200);
    expect(isAllowedHost).toHaveBeenCalledWith(
      'github.com',
      primary.workspaceCwd,
      primary.env.effectiveEnv,
    );
    expect(fetchWorkspaceDecision).toHaveBeenCalledWith(
      primary.workspaceCwd,
      42,
      expect.objectContaining({ repo: 'Owner/Repo' }),
    );
  });

  it('maps core failures with sanitized messages and HTTP statuses', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const cases: Array<{
      result: FetchGitHubPullRequestDecisionResult;
      status: number;
      code: string;
      retryable: boolean;
    }> = [
      {
        result: {
          kind: 'error',
          reason: 'invalid_input',
          message: 'Invalid pull request repository.',
        },
        status: 400,
        code: 'invalid_pr_action',
        retryable: false,
      },
      {
        result: {
          kind: 'error',
          reason: 'forbidden',
          message: `cannot read ${primary.workspaceCwd} using /Users/alice/.local/bin/gh`,
          binary: '/Users/alice/.local/bin/gh',
        },
        status: 403,
        code: 'pr_action_forbidden',
        retryable: false,
      },
      {
        result: {
          kind: 'error',
          reason: 'not_found',
          message: 'Pull request was not found on GitHub.',
        },
        status: 404,
        code: 'pr_not_found',
        retryable: false,
      },
      {
        result: {
          kind: 'error',
          reason: 'rate_limited',
          message: 'API rate limit exceeded',
        },
        status: 503,
        code: 'github_rate_limited',
        retryable: true,
      },
      {
        result: {
          kind: 'error',
          reason: 'timed_out',
          message: 'gh api graphql timed out',
        },
        status: 503,
        code: 'github_timeout',
        retryable: true,
      },
      {
        result: {
          kind: 'error',
          reason: 'cli_unavailable',
          message: 'GitHub CLI is missing',
        },
        status: 502,
        code: 'github_cli_unavailable',
        retryable: false,
      },
      {
        result: {
          kind: 'error',
          reason: 'unprocessable',
          message: 'Unprocessable pull request state',
        },
        status: 422,
        code: 'pr_action_unprocessable',
        retryable: false,
      },
    ];

    for (const item of cases) {
      const fetchWorkspaceDecision = vi.fn(async () => item.result);
      const { app } = createApp({
        runtimes: [primary],
        fetchWorkspaceDecision:
          fetchWorkspaceDecision as WorkspaceGitHubPrDecisionRouteDeps['fetchWorkspaceDecision'],
      });
      const response = await request(app).get(
        '/workspaces/primary/github/prs/42/decision',
      );
      expect(response.status).toBe(item.status);
      expect(response.body.code).toBe(item.code);
      expect(response.body.retryable).toBe(item.retryable);
      expect(response.body.error).not.toContain(primary.workspaceCwd);
      if (item.result.kind === 'error' && item.result.binary) {
        expect(response.body.error).not.toContain(item.result.binary);
        expect(response.body.error).toContain('<path>');
      }
    }
  });

  it('uses the cache, honors refresh, and can be invalidated', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    let now = 5000;
    const cache = createWorkspacePrDecisionCache({ now: () => now });
    const { app, fetchWorkspaceDecision } = createApp({
      runtimes: [primary],
      cache,
    });

    const first = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(first.status).toBe(200);
    expect(first.body.fetchedAt).toBe(5000);
    expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(1);

    now = 6000;
    const cached = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(cached.body.fetchedAt).toBe(5000);
    expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(1);

    now = 7000;
    const refreshed = await request(app).get(
      '/workspaces/primary/github/prs/42/decision?refresh=1',
    );
    expect(refreshed.body.fetchedAt).toBe(7000);
    expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(2);

    cache.invalidate(primary.workspaceCwd, 42);
    now = 8000;
    const afterInvalidate = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(afterInvalidate.body.fetchedAt).toBe(8000);
    expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(3);
  });

  it('coalesces concurrent requests for the same decision', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    let resolveDecision:
      | ((value: FetchGitHubPullRequestDecisionResult) => void)
      | undefined;
    const fetchWorkspaceDecision = vi.fn(
      () =>
        new Promise<FetchGitHubPullRequestDecisionResult>((resolve) => {
          resolveDecision = resolve;
        }),
    );
    const { app } = createApp({
      runtimes: [primary],
      fetchWorkspaceDecision:
        fetchWorkspaceDecision as WorkspaceGitHubPrDecisionRouteDeps['fetchWorkspaceDecision'],
    });

    const firstPromise = request(app)
      .get('/workspaces/primary/github/prs/42/decision')
      .then((response) => response);
    const secondPromise = request(app)
      .get('/workspaces/primary/github/prs/42/decision')
      .then((response) => response);
    for (
      let i = 0;
      i < 100 && fetchWorkspaceDecision.mock.calls.length === 0;
      i += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(1);
    resolveDecision?.(okResult());
    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body.decision).toEqual(sampleDecision());
    expect(second.body.decision).toEqual(sampleDecision());
  });

  it('returns structured verification and preserves cache and refresh behavior', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const verification = {
      status: 'passed' as const,
      reason: 'merge_ready' as const,
      headSha: 'a'.repeat(40),
      assertionsPassed: 8,
      assertionsFailed: 0,
      assertionsTotal: 8,
      updatedAt: '2026-12-17T10:00:00Z',
      commentId: 'IC_verify',
      isStale: false,
      url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-1',
      body: 'Merge Ready report body',
    };
    const staleVerification = {
      ...verification,
      status: 'failed' as const,
      reason: 'findings' as const,
      headSha: 'b'.repeat(40),
      isStale: true,
    };
    const fetchWorkspaceDecision = vi
      .fn()
      .mockResolvedValueOnce(okResult(sampleDecision({ verification })))
      .mockResolvedValueOnce(
        okResult(sampleDecision({ verification: staleVerification })),
      );
    const { app } = createApp({
      runtimes: [primary],
      fetchWorkspaceDecision:
        fetchWorkspaceDecision as unknown as WorkspaceGitHubPrDecisionRouteDeps['fetchWorkspaceDecision'],
      now: () => 1000,
    });

    const first = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(first.status).toBe(200);
    expect(first.body.decision.verification).toEqual(verification);
    expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(1);

    const cached = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(cached.status).toBe(200);
    expect(cached.body.decision.verification).toEqual(verification);
    expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(1);

    const refreshed = await request(app).get(
      '/workspaces/primary/github/prs/42/decision?refresh=1',
    );
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.decision.verification).toEqual(staleVerification);
    expect(fetchWorkspaceDecision).toHaveBeenCalledTimes(2);
  });

  it('enriches with automation reports and stays fail-open on report errors', async () => {
    const primary = createRuntimeWithDirs(tmpRoot, 'primary', true, true);
    const fetchAutomationReports = vi.fn(async () => [
      { kind: 'verify', verdict: 'merge_ready' },
    ]);
    const { app } = createApp({
      runtimes: [primary],
      fetchAutomationReports,
    });
    const okResponse = await request(app).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(okResponse.status).toBe(200);
    expect(okResponse.body.automationReports).toEqual([
      { kind: 'verify', verdict: 'merge_ready' },
    ]);
    expect(fetchAutomationReports).toHaveBeenCalledWith(
      sampleDecision(),
      primary,
      expect.any(AbortSignal),
    );

    const failing = vi.fn(async () => {
      throw new Error(`report failed under ${primary.workspaceCwd}`);
    });
    const { app: failOpenApp } = createApp({
      runtimes: [primary],
      fetchAutomationReports: failing,
    });
    const failOpen = await request(failOpenApp).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(failOpen.status).toBe(200);
    expect(failOpen.body.decision).toEqual(sampleDecision());
    expect(failOpen.body.automationReports).toBeUndefined();
    expect(failOpen.body.automationReportsError).toBe(
      'report failed under <workspace>',
    );

    const warningHook = vi.fn(async () => ({
      reports: [{ kind: 'verify', verdict: 'merge_ready' }],
      warnings: ['Ignoring invalid rule.'],
    }));
    const { app: warningApp } = createApp({
      runtimes: [primary],
      fetchAutomationReports: warningHook,
    });
    const warned = await request(warningApp).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(warned.status).toBe(200);
    expect(warned.body.automationReports).toEqual([
      { kind: 'verify', verdict: 'merge_ready' },
    ]);
    expect(warned.body.automationReportWarnings).toEqual([
      'Ignoring invalid rule.',
    ]);

    const undefinedHook = vi.fn(async () => undefined);
    const { app: emptyApp } = createApp({
      runtimes: [primary],
      fetchAutomationReports: undefinedHook,
    });
    const empty = await request(emptyApp).get(
      '/workspaces/primary/github/prs/42/decision',
    );
    expect(empty.status).toBe(200);
    expect(empty.body).not.toHaveProperty('automationReports');
    expect(empty.body).not.toHaveProperty('automationReportsError');
  });
});
