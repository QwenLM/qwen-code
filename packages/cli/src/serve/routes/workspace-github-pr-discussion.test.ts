/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CreateGitHubPullRequestCommentResult,
  FetchGitHubPullRequestDiscussionResult,
  GitHubPullRequestDiscussion,
} from '@qwen-code/qwen-code-core/utils/github-pr-discussion.js';
import type { ResolveWorkspacePullRequestUrlResult } from '@qwen-code/qwen-code-core/utils/github-pr-maintainer-actions.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY,
  WORKSPACE_PR_DISCUSSION_CACHE_MAX_ENTRIES,
  WORKSPACE_PR_DISCUSSION_CACHE_TTL_MS,
  createWorkspacePrDiscussionCache,
  registerWorkspaceGitHubPrDiscussionRoutes,
  type WorkspaceGitHubPrDiscussionRouteDeps,
} from './workspace-github-pr-discussion.js';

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

function sampleDiscussion(
  overrides: Partial<GitHubPullRequestDiscussion> = {},
): GitHubPullRequestDiscussion {
  return {
    number: 42,
    url: 'https://github.com/QwenLM/qwen-code/pull/42',
    title: 'Add PR discussion panel',
    author: 'octocat',
    createdAt: '2026-12-16T00:00:00Z',
    updatedAt: '2026-12-17T00:00:00Z',
    headSha: 'a'.repeat(40),
    body: '## Summary\n\nAdds discussion panel.',
    comments: [
      {
        id: 'IC_1',
        kind: 'issue_comment',
        author: 'alice',
        createdAt: '2026-12-17T00:00:00Z',
        body: 'Looks great!',
      },
    ],
    commentsHasMore: false,
    commentsTotalCount: 1,
    reviewThreads: [],
    ...overrides,
  };
}

function okDiscussion(
  discussion: GitHubPullRequestDiscussion = sampleDiscussion(),
): FetchGitHubPullRequestDiscussionResult {
  return { kind: 'ok', discussion };
}

function okResolve(
  overrides: Partial<
    Extract<ResolveWorkspacePullRequestUrlResult, { kind: 'ok' }>
  > = {},
): ResolveWorkspacePullRequestUrlResult {
  return {
    kind: 'ok',
    number: 42,
    url: 'https://github.com/QwenLM/qwen-code/pull/42',
    state: 'open',
    host: 'github.com',
    ...overrides,
  };
}

function okComment(): CreateGitHubPullRequestCommentResult {
  return {
    kind: 'ok',
    comment: {
      id: '987654',
      author: 'wenshao',
      createdAt: '2026-12-19T12:00:00Z',
      body: 'Posted comment',
      url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-987654',
    },
  };
}

function createApp(options: {
  runtimes: WorkspaceRuntime[];
  mutate?: (opts?: { strict?: boolean }) => RequestHandler;
  fetchWorkspaceDiscussion?: WorkspaceGitHubPrDiscussionRouteDeps['fetchWorkspaceDiscussion'];
  resolvePullRequestUrl?: WorkspaceGitHubPrDiscussionRouteDeps['resolvePullRequestUrl'];
  createComment?: WorkspaceGitHubPrDiscussionRouteDeps['createComment'];
  isAllowedHost?: WorkspaceGitHubPrDiscussionRouteDeps['isAllowedHost'];
  onPrMutated?: WorkspaceGitHubPrDiscussionRouteDeps['onPrMutated'];
  cache?: WorkspaceGitHubPrDiscussionRouteDeps['cache'];
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  now?: () => number;
}) {
  const app = express();
  app.use(express.json());
  const mutateCalls: Array<{ strict?: boolean } | undefined> = [];
  const mutate =
    options.mutate ??
    ((opts?: { strict?: boolean }): RequestHandler => {
      mutateCalls.push(opts);
      return (_req, _res, next) => next();
    });
  const fetchWorkspaceDiscussion = vi.fn(
    options.fetchWorkspaceDiscussion ??
      (async () => okDiscussion() as FetchGitHubPullRequestDiscussionResult),
  );
  const resolvePullRequestUrl = vi.fn(
    options.resolvePullRequestUrl ??
      (async () => okResolve() as ResolveWorkspacePullRequestUrlResult),
  );
  const createComment = vi.fn(
    options.createComment ??
      (async () => okComment() as CreateGitHubPullRequestCommentResult),
  );
  const onPrMutated = vi.fn(options.onPrMutated ?? (() => {}));

  registerWorkspaceGitHubPrDiscussionRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry(options.runtimes),
    sendBridgeError,
    mutate,
    fetchWorkspaceDiscussion:
      fetchWorkspaceDiscussion as unknown as WorkspaceGitHubPrDiscussionRouteDeps['fetchWorkspaceDiscussion'],
    resolvePullRequestUrl:
      resolvePullRequestUrl as unknown as WorkspaceGitHubPrDiscussionRouteDeps['resolvePullRequestUrl'],
    createComment:
      createComment as unknown as WorkspaceGitHubPrDiscussionRouteDeps['createComment'],
    isAllowedHost: options.isAllowedHost ?? (async () => true),
    onPrMutated,
    ...(options.cache ? { cache: options.cache } : {}),
    ...(options.cacheTtlMs !== undefined
      ? { cacheTtlMs: options.cacheTtlMs }
      : {}),
    ...(options.maxCacheEntries !== undefined
      ? { maxCacheEntries: options.maxCacheEntries }
      : {}),
    ...(options.now ? { now: options.now } : {}),
  });

  return {
    app,
    mutateCalls,
    fetchWorkspaceDiscussion,
    resolvePullRequestUrl,
    createComment,
    onPrMutated,
  };
}

describe('workspace-github-pr-discussion cache', () => {
  it('exports capability and default bounds', () => {
    expect(WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY).toBe(
      'workspace_github_pr_discussion',
    );
    expect(WORKSPACE_PR_DISCUSSION_CACHE_TTL_MS).toBe(30_000);
    expect(WORKSPACE_PR_DISCUSSION_CACHE_MAX_ENTRIES).toBe(64);
  });

  it('keys before cursors separately, expires by TTL, and invalidates all pages for a PR', async () => {
    let now = 1000;
    const cache = createWorkspacePrDiscussionCache({ now: () => now });
    const loader = vi.fn(async () => okDiscussion());

    const initial = await cache.getOrLoad(
      '/not/a/repo',
      'o/r',
      42,
      undefined,
      loader,
    );
    expect(initial.fetchedAt).toBe(1000);
    await cache.getOrLoad('/not/a/repo', 'o/r', 42, undefined, loader);
    expect(loader).toHaveBeenCalledTimes(1);

    await cache.getOrLoad('/not/a/repo', 'o/r', 42, 'CURSOR_1', loader);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(cache.get('/not/a/repo', 'o/r', 42, 'CURSOR_1')).toBeDefined();

    now = 1000 + 30_000;
    await cache.getOrLoad('/not/a/repo', 'o/r', 42, undefined, loader);
    expect(loader).toHaveBeenCalledTimes(3);

    await cache.getOrLoad('/not/a/repo', 'o/r', 42, 'CURSOR_1', loader);
    expect(loader).toHaveBeenCalledTimes(4);

    cache.invalidate('/not/a/repo', 42);
    expect(cache.get('/not/a/repo', 'o/r', 42, undefined)).toBeUndefined();
    expect(cache.get('/not/a/repo', 'o/r', 42, 'CURSOR_1')).toBeUndefined();
  });

  it('evicts least recently used entries past maxEntries', async () => {
    const cache = createWorkspacePrDiscussionCache({ maxEntries: 2 });
    const loader = vi.fn(async () => okDiscussion());

    await cache.getOrLoad('/not/a/repo', undefined, 1, undefined, loader);
    await cache.getOrLoad('/not/a/repo', undefined, 2, undefined, loader);
    // Touch PR 1 so PR 2 becomes least-recently-used.
    expect(cache.get('/not/a/repo', undefined, 1)).toBeDefined();
    await cache.getOrLoad('/not/a/repo', undefined, 3, undefined, loader);

    expect(cache.get('/not/a/repo', undefined, 1)).toBeDefined();
    expect(cache.get('/not/a/repo', undefined, 2)).toBeUndefined();
    expect(cache.get('/not/a/repo', undefined, 3)).toBeDefined();
  });

  it('coalesces inflight loads and aborts upstream only when the last subscriber disconnects', async () => {
    const cache = createWorkspacePrDiscussionCache();
    let capturedSignal: AbortSignal | undefined;
    let resolveLoad!: (v: FetchGitHubPullRequestDiscussionResult) => void;
    const loader = vi.fn((signal: AbortSignal) => {
      capturedSignal = signal;
      return new Promise<FetchGitHubPullRequestDiscussionResult>((res) => {
        resolveLoad = res;
      });
    });

    const sub1 = new AbortController();
    const sub2 = new AbortController();
    const p1 = cache.getOrLoad('/x', undefined, 42, undefined, loader, {
      signal: sub1.signal,
    });
    const p2 = cache.getOrLoad('/x', undefined, 42, undefined, loader, {
      signal: sub2.signal,
    });
    await Promise.resolve();
    expect(loader).toHaveBeenCalledTimes(1);

    sub1.abort();
    expect((await p1).result.kind).toBe('error');
    expect(capturedSignal?.aborted).toBe(false);

    sub2.abort();
    expect((await p2).result.kind).toBe('error');
    expect(capturedSignal?.aborted).toBe(true);

    resolveLoad(okDiscussion());
    await Promise.resolve();
    expect(cache.get('/x', undefined, 42)).toBeUndefined();
  });
});

describe('workspace-github-pr-discussion routes', () => {
  let tmpDir: string;
  let primary: WorkspaceRuntime;
  let secondary: WorkspaceRuntime;
  let untrusted: WorkspaceRuntime;
  let closed: WorkspaceRuntime;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-pr-disc-route-'));
    primary = createRuntimeWithDirs(tmpDir, 'primary', true, true);
    secondary = createRuntimeWithDirs(tmpDir, 'secondary', false, true);
    untrusted = createRuntimeWithDirs(tmpDir, 'untrusted', false, false);
    closed = createRuntimeWithDirs(tmpDir, 'closed', false, true, true);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('GET /workspaces/:workspace/github/prs/:number/discussion', () => {
    it('returns bounded discussion for selected runtime, caches hits, and bypasses with refresh', async () => {
      let now = 5000;
      const { app, fetchWorkspaceDiscussion } = createApp({
        runtimes: [primary, secondary],
        now: () => now,
      });

      const first = await request(app).get(
        '/workspaces/secondary/github/prs/42/discussion?repo=QwenLM/qwen-code&before=CURSOR_50',
      );
      expect(first.status).toBe(200);
      expect(first.headers['cache-control']).toBe('no-store');
      expect(first.body).toMatchObject({
        v: 1,
        workspaceCwd: secondary.workspaceCwd,
        fetchedAt: 5000,
        discussion: { number: 42, title: 'Add PR discussion panel' },
      });
      expect(fetchWorkspaceDiscussion).toHaveBeenCalledWith(
        secondary.workspaceCwd,
        42,
        expect.objectContaining({
          repo: 'QwenLM/qwen-code',
          before: 'CURSOR_50',
          env: secondary.env.effectiveEnv,
        }),
      );

      // Cached hit does not re-fetch.
      const cached = await request(app).get(
        '/workspaces/secondary/github/prs/42/discussion?repo=QwenLM/qwen-code&before=CURSOR_50',
      );
      expect(cached.status).toBe(200);
      expect(fetchWorkspaceDiscussion).toHaveBeenCalledTimes(1);

      // refresh=1 bypasses cache.
      now = 6000;
      const refreshed = await request(app).get(
        '/workspaces/secondary/github/prs/42/discussion?repo=QwenLM/qwen-code&before=CURSOR_50&refresh=1',
      );
      expect(refreshed.status).toBe(200);
      expect(refreshed.body.fetchedAt).toBe(6000);
      expect(fetchWorkspaceDiscussion).toHaveBeenCalledTimes(2);
    });

    it('fails closed on unknown, untrusted, or closed workspaces without falling back to primary', async () => {
      const { app, fetchWorkspaceDiscussion } = createApp({
        runtimes: [primary, untrusted, closed],
      });

      const unknownRes = await request(app).get(
        `/workspaces/${encodeURIComponent('/does/not/exist')}/github/prs/42/discussion`,
      );
      expect(unknownRes.status).toBe(400);
      expect(unknownRes.body.code).toBe('workspace_mismatch');

      const untrustedRes = await request(app).get(
        '/workspaces/untrusted/github/prs/42/discussion',
      );
      expect(untrustedRes.status).toBe(403);
      expect(untrustedRes.body.code).toBe('untrusted_workspace');

      const closedRes = await request(app).get(
        '/workspaces/closed/github/prs/42/discussion',
      );
      expect(closedRes.status).toBe(503);
      expect(closedRes.body.code).toBe('workspace_runtime_unavailable');

      expect(fetchWorkspaceDiscussion).not.toHaveBeenCalled();
    });

    it('rejects invalid prNumber, before cursor, repo host, and disallowed discussion URL host', async () => {
      const { app, fetchWorkspaceDiscussion } = createApp({
        runtimes: [primary],
        isAllowedHost: async (host) => host === 'github.com',
      });

      expect(
        (await request(app).get('/workspaces/primary/github/prs/0/discussion'))
          .status,
      ).toBe(400);
      expect(
        (
          await request(app).get(
            '/workspaces/primary/github/prs/42/discussion?before=has%20space',
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await request(app).get(
            '/workspaces/primary/github/prs/42/discussion?before=a&before=b',
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await request(app).get(
            '/workspaces/primary/github/prs/42/discussion?repo=--flag',
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await request(app).get(
            '/workspaces/primary/github/prs/42/discussion?repo=evil.example/org/repo',
          )
        ).status,
      ).toBe(400);
      expect(fetchWorkspaceDiscussion).not.toHaveBeenCalled();

      fetchWorkspaceDiscussion.mockResolvedValueOnce(
        okDiscussion(
          sampleDiscussion({ url: 'https://evil.example/org/repo/pull/42' }),
        ),
      );
      const badReturnedHost = await request(app).get(
        '/workspaces/primary/github/prs/42/discussion',
      );
      expect(badReturnedHost.status).toBe(400);
      expect(badReturnedHost.body.code).toBe('invalid_pr_reference');
    });

    it('maps core failures to HTTP status codes with retryable semantics', async () => {
      const { app, fetchWorkspaceDiscussion } = createApp({
        runtimes: [primary],
      });
      fetchWorkspaceDiscussion.mockResolvedValueOnce({
        kind: 'error',
        reason: 'timed_out',
        message: 'gh timed out',
      });
      const timeoutRes = await request(app).get(
        '/workspaces/primary/github/prs/42/discussion',
      );
      expect(timeoutRes.status).toBe(503);
      expect(timeoutRes.body).toMatchObject({
        code: 'github_timeout',
        retryable: true,
      });
    });
  });

  describe('POST /workspaces/:workspace/github/prs/:number/comments', () => {
    it('enforces strict mutate middleware, creates comment, invalidates discussion cache, and invokes onPrMutated', async () => {
      const cache = createWorkspacePrDiscussionCache();
      const {
        app,
        mutateCalls,
        fetchWorkspaceDiscussion,
        resolvePullRequestUrl,
        createComment,
        onPrMutated,
      } = createApp({
        runtimes: [primary, secondary],
        cache,
      });

      expect(mutateCalls).toEqual([{ strict: true }]);

      // Warm discussion cache first.
      expect(
        (
          await request(app).get(
            '/workspaces/secondary/github/prs/42/discussion',
          )
        ).status,
      ).toBe(200);
      expect(fetchWorkspaceDiscussion).toHaveBeenCalledTimes(1);

      const postRes = await request(app)
        .post('/workspaces/secondary/github/prs/42/comments')
        .send({ body: 'Thanks!\n\nLGTM.', repo: 'QwenLM/qwen-code' });

      expect(postRes.status).toBe(201);
      expect(postRes.body).toEqual({
        v: 1,
        workspaceCwd: secondary.workspaceCwd,
        prNumber: 42,
        comment: {
          id: '987654',
          author: 'wenshao',
          createdAt: '2026-12-19T12:00:00Z',
          body: 'Posted comment',
          url: 'https://github.com/QwenLM/qwen-code/pull/42#issuecomment-987654',
        },
      });
      expect(resolvePullRequestUrl).toHaveBeenCalledWith(
        secondary.workspaceCwd,
        42,
        expect.objectContaining({
          repo: 'QwenLM/qwen-code',
          env: secondary.env.effectiveEnv,
        }),
      );
      expect(createComment).toHaveBeenCalledWith(
        'https://github.com/QwenLM/qwen-code/pull/42',
        secondary.workspaceCwd,
        expect.objectContaining({
          body: 'Thanks!\n\nLGTM.',
          env: secondary.env.effectiveEnv,
        }),
      );
      expect(onPrMutated).toHaveBeenCalledWith(secondary.workspaceCwd, 42);

      // Next discussion read must bypass invalidated cache and hit loader again.
      expect(
        (
          await request(app).get(
            '/workspaces/secondary/github/prs/42/discussion',
          )
        ).status,
      ).toBe(200);
      expect(fetchWorkspaceDiscussion).toHaveBeenCalledTimes(2);
    });

    it('rejects unknown keys, invalid bodies, conflicting selectors, and escaped cwd in body', async () => {
      const { app, resolvePullRequestUrl, createComment } = createApp({
        runtimes: [primary],
      });

      const unknownKeyRes = await request(app)
        .post('/workspaces/primary/github/prs/42/comments')
        .send({ body: 'Hi', unexpected: true });
      expect(unknownKeyRes.status).toBe(400);
      expect(unknownKeyRes.body.code).toBe('invalid_pr_action');

      const emptyBodyRes = await request(app)
        .post('/workspaces/primary/github/prs/42/comments')
        .send({ body: '   ' });
      expect(emptyBodyRes.status).toBe(400);

      const controlBodyRes = await request(app)
        .post('/workspaces/primary/github/prs/42/comments')
        .send({ body: 'hi\u0000there' });
      expect(controlBodyRes.status).toBe(400);

      const conflictRepoRes = await request(app)
        .post('/workspaces/primary/github/prs/42/comments?repo=a/b')
        .send({ body: 'Hi', repo: 'c/d' });
      expect(conflictRepoRes.status).toBe(400);
      expect(conflictRepoRes.body.code).toBe('invalid_pr_reference');

      const escapedCwdRes = await request(app)
        .post('/workspaces/primary/github/prs/42/comments')
        .send({ body: 'Hi', cwd: os.tmpdir() });
      expect(escapedCwdRes.status).toBe(400);
      expect(escapedCwdRes.body.error).toBe('invalid_cwd');

      expect(resolvePullRequestUrl).not.toHaveBeenCalled();
      expect(createComment).not.toHaveBeenCalled();

      // Valid subdirectory cwd inside workspace flows through body.cwd.
      const subDir = path.join(primary.workspaceCwd, 'nested');
      fs.mkdirSync(subDir, { recursive: true });
      const validBodyCwdRes = await request(app)
        .post('/workspaces/primary/github/prs/42/comments')
        .send({ body: 'From subdir', cwd: subDir });
      expect(validBodyCwdRes.status).toBe(201);
      const expectedResolvedSubDir = fs.realpathSync(subDir);
      expect(resolvePullRequestUrl).toHaveBeenCalledWith(
        expectedResolvedSubDir,
        42,
        expect.anything(),
      );
      expect(createComment).toHaveBeenCalledWith(
        'https://github.com/QwenLM/qwen-code/pull/42',
        expectedResolvedSubDir,
        expect.objectContaining({ body: 'From subdir' }),
      );
    });

    it('refuses disallowed host before invoking createComment', async () => {
      const { app, resolvePullRequestUrl, createComment } = createApp({
        runtimes: [primary],
        isAllowedHost: async (host) => host === 'github.com',
        resolvePullRequestUrl: async () =>
          okResolve({
            url: 'https://evil.example/org/repo/pull/42',
            host: 'evil.example',
          }),
      });

      const disallowedRepoRes = await request(app)
        .post('/workspaces/primary/github/prs/42/comments')
        .send({ body: 'Hi', repo: 'evil.example/org/repo' });
      expect(disallowedRepoRes.status).toBe(400);
      expect(disallowedRepoRes.body.code).toBe('invalid_pr_reference');
      expect(resolvePullRequestUrl).not.toHaveBeenCalled();

      const disallowedResolvedRes = await request(app)
        .post('/workspaces/primary/github/prs/42/comments')
        .send({ body: 'Hi' });
      expect(disallowedResolvedRes.status).toBe(400);
      expect(disallowedResolvedRes.body.code).toBe('invalid_pr_reference');
      expect(resolvePullRequestUrl).toHaveBeenCalledTimes(1);
      expect(createComment).not.toHaveBeenCalled();
    });

    it('fails closed on unknown, untrusted, or closed workspaces and marks mutation timeout non-retryable', async () => {
      const { app, createComment } = createApp({
        runtimes: [primary, untrusted, closed],
      });

      expect(
        (
          await request(app)
            .post('/workspaces/untrusted/github/prs/42/comments')
            .send({ body: 'Hi' })
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .post('/workspaces/closed/github/prs/42/comments')
            .send({ body: 'Hi' })
        ).status,
      ).toBe(503);
      expect(createComment).not.toHaveBeenCalled();

      createComment.mockResolvedValueOnce({
        kind: 'error',
        reason: 'timed_out',
        message: 'gh timed out',
      });
      const timeoutRes = await request(app)
        .post('/workspaces/primary/github/prs/42/comments')
        .send({ body: 'Hi' });
      expect(timeoutRes.status).toBe(503);
      expect(timeoutRes.body).toMatchObject({
        code: 'github_timeout',
        retryable: false,
      });
    });
  });
});
