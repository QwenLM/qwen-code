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

const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/42';

function makeRuntime(
  root: string,
  name: string,
  primary: boolean,
  trusted: boolean,
  closed = false,
): WorkspaceRuntime {
  const workspaceCwd = path.join(root, name, 'repo');
  const sessionRuntimeBaseDir = path.join(root, name, 'runtime');
  fs.mkdirSync(workspaceCwd, { recursive: true });
  fs.mkdirSync(sessionRuntimeBaseDir, { recursive: true });
  const generationGuard = createWorkspaceGenerationGuard();
  if (closed) generationGuard.close();
  return {
    workspaceId: name,
    workspaceCwd,
    sessionRuntimeBaseDir,
    primary,
    trusted,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: { PATH: process.env['PATH'], CUSTOM_WS: name },
    },
    bridge: {
      markSessionCatalogChanged: vi.fn(),
    } as unknown as AcpSessionBridge,
    generationGuard,
  } as unknown as WorkspaceRuntime;
}

const okDiscussion = (
  o: Partial<GitHubPullRequestDiscussion> = {},
): FetchGitHubPullRequestDiscussionResult => ({
  kind: 'ok',
  discussion: {
    number: 42,
    url: PR_URL,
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
    ...o,
  },
});

const okResolve = (
  o: Partial<
    Extract<ResolveWorkspacePullRequestUrlResult, { kind: 'ok' }>
  > = {},
): ResolveWorkspacePullRequestUrlResult => ({
  kind: 'ok',
  number: 42,
  url: PR_URL,
  state: 'open',
  host: 'github.com',
  ...o,
});

const POSTED_COMMENT = {
  id: '987654',
  author: 'wenshao',
  createdAt: '2026-12-19T12:00:00Z',
  body: 'Posted comment',
  url: `${PR_URL}#issuecomment-987654`,
};
const okComment = (): CreateGitHubPullRequestCommentResult => ({
  kind: 'ok',
  comment: POSTED_COMMENT,
});

function createApp(
  opts: Partial<WorkspaceGitHubPrDiscussionRouteDeps> & {
    runtimes: WorkspaceRuntime[];
  },
) {
  const app = express();
  app.use(express.json());
  const mutateCalls: Array<{ strict?: boolean } | undefined> = [];
  const mutate =
    opts.mutate ??
    ((m?: { strict?: boolean }): RequestHandler => {
      mutateCalls.push(m);
      return (_req, _res, next) => next();
    });
  const fetchWorkspaceDiscussion = vi.fn(
    opts.fetchWorkspaceDiscussion ?? (async () => okDiscussion()),
  );
  const resolvePullRequestUrl = vi.fn(
    opts.resolvePullRequestUrl ?? (async () => okResolve()),
  );
  const createComment = vi.fn(opts.createComment ?? (async () => okComment()));
  const onPrMutated = vi.fn(opts.onPrMutated ?? (() => {}));

  registerWorkspaceGitHubPrDiscussionRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry(opts.runtimes),
    sendBridgeError,
    mutate,
    fetchWorkspaceDiscussion:
      fetchWorkspaceDiscussion as unknown as WorkspaceGitHubPrDiscussionRouteDeps['fetchWorkspaceDiscussion'],
    resolvePullRequestUrl:
      resolvePullRequestUrl as unknown as WorkspaceGitHubPrDiscussionRouteDeps['resolvePullRequestUrl'],
    createComment:
      createComment as unknown as WorkspaceGitHubPrDiscussionRouteDeps['createComment'],
    isAllowedHost: opts.isAllowedHost ?? (async () => true),
    onPrMutated,
    ...(opts.cache ? { cache: opts.cache } : {}),
    ...(opts.now ? { now: opts.now } : {}),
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
  it('enforces defaults, cursor keying, TTL expiry, LRU eviction, and invalidation', async () => {
    expect(WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY).toBe(
      'workspace_github_pr_discussion',
    );
    expect(WORKSPACE_PR_DISCUSSION_CACHE_TTL_MS).toBe(30_000);
    expect(WORKSPACE_PR_DISCUSSION_CACHE_MAX_ENTRIES).toBe(64);

    let now = 1000;
    const cache = createWorkspacePrDiscussionCache({
      now: () => now,
      maxEntries: 2,
    });
    const loader = vi.fn(async () => okDiscussion());

    expect(
      (await cache.getOrLoad('/r', 'o/r', 42, undefined, loader)).fetchedAt,
    ).toBe(1000);
    await cache.getOrLoad('/r', 'o/r', 42, undefined, loader);
    expect(loader).toHaveBeenCalledTimes(1);
    await cache.getOrLoad('/r', 'o/r', 42, 'C1', loader);
    expect(loader).toHaveBeenCalledTimes(2);

    now = 31_000;
    await cache.getOrLoad('/r', 'o/r', 42, undefined, loader);
    expect(loader).toHaveBeenCalledTimes(3);
    cache.invalidate('/r', 42);
    expect(cache.get('/r', 'o/r', 42, undefined)).toBeUndefined();
    expect(cache.get('/r', 'o/r', 42, 'C1')).toBeUndefined();

    // LRU eviction past maxEntries=2.
    await cache.getOrLoad('/r', undefined, 1, undefined, loader);
    await cache.getOrLoad('/r', undefined, 2, undefined, loader);
    expect(cache.get('/r', undefined, 1)).toBeDefined();
    await cache.getOrLoad('/r', undefined, 3, undefined, loader);
    expect(cache.get('/r', undefined, 1)).toBeDefined();
    expect(cache.get('/r', undefined, 2)).toBeUndefined();
    expect(cache.get('/r', undefined, 3)).toBeDefined();
  });

  it('coalesces inflight loads and aborts upstream only when last subscriber disconnects', async () => {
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
    primary = makeRuntime(tmpDir, 'primary', true, true);
    secondary = makeRuntime(tmpDir, 'secondary', false, true);
    untrusted = makeRuntime(tmpDir, 'untrusted', false, false);
    closed = makeRuntime(tmpDir, 'closed', false, true, true);
  });

  afterEach(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  it('serves GET discussion for selected runtime, caches hits, refreshes, and maps timeouts', async () => {
    let now = 5000;
    const { app, fetchWorkspaceDiscussion } = createApp({
      runtimes: [primary, secondary],
      now: () => now,
    });
    const getD = (ws: string, q = '') =>
      request(app).get(`/workspaces/${ws}/github/prs/42/discussion${q}`);
    const first = await getD(
      'secondary',
      '?repo=QwenLM/qwen-code&before=CURSOR_50',
    );
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body).toMatchObject({
      v: 1,
      workspaceCwd: secondary.workspaceCwd,
      fetchedAt: 5000,
      discussion: { number: 42 },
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

    expect(
      (await getD('secondary', '?repo=QwenLM/qwen-code&before=CURSOR_50'))
        .status,
    ).toBe(200);
    expect(fetchWorkspaceDiscussion).toHaveBeenCalledTimes(1);

    now = 6000;
    const refreshed = await getD(
      'secondary',
      '?repo=QwenLM/qwen-code&before=CURSOR_50&refresh=1',
    );
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.fetchedAt).toBe(6000);
    expect(fetchWorkspaceDiscussion).toHaveBeenCalledTimes(2);

    // A different gh env fingerprint must not reuse another token's entry.
    const q = '?repo=QwenLM/qwen-code&before=CURSOR_50';
    Object.assign(secondary.env.effectiveEnv!, { GH_TOKEN: 'token-b' });
    await getD('secondary', q);
    expect(fetchWorkspaceDiscussion).toHaveBeenCalledTimes(3);
    // gh also reads GITHUB_ENTERPRISE_TOKEN for GHES hosts.
    Object.assign(secondary.env.effectiveEnv!, {
      GITHUB_ENTERPRISE_TOKEN: 'ent-b',
    });
    await getD('secondary', q);
    expect(fetchWorkspaceDiscussion).toHaveBeenCalledTimes(4);

    fetchWorkspaceDiscussion.mockResolvedValueOnce({
      kind: 'error',
      reason: 'timed_out',
      message: 'gh timed out',
    });
    const timeoutRes = await getD('primary');
    expect(timeoutRes.status).toBe(503);
    expect(timeoutRes.body).toMatchObject({
      code: 'github_timeout',
      retryable: true,
    });
  });

  it('fails closed on unknown/untrusted/closed workspaces and validates GET inputs & returned host', async () => {
    const { app, fetchWorkspaceDiscussion } = createApp({
      runtimes: [primary, untrusted, closed],
      isAllowedHost: async (host) => host === 'github.com',
    });
    const base = '/workspaces/primary/github/prs';
    const wsD = (ws: string) => `/workspaces/${ws}/github/prs/42/discussion`;
    for (const [p, status, code] of [
      [wsD(encodeURIComponent('/missing')), 400, 'workspace_mismatch'],
      [wsD('untrusted'), 403, 'untrusted_workspace'],
      [wsD('closed'), 503, 'workspace_runtime_unavailable'],
      [`${base}/0/discussion`, 400, undefined],
      [`${base}/42/discussion?before=has%20space`, 400, undefined],
      [`${base}/42/discussion?before=a&before=b`, 400, undefined],
      [`${base}/42/discussion?repo=--flag`, 400, undefined],
      [`${base}/42/discussion?repo=evil.example/org/repo`, 400, undefined],
    ] as const) {
      const r = await request(app).get(p);
      expect(r.status).toBe(status);
      if (code) expect(r.body.code).toBe(code);
    }
    expect(fetchWorkspaceDiscussion).not.toHaveBeenCalled();

    fetchWorkspaceDiscussion.mockResolvedValueOnce(
      okDiscussion({ url: 'https://evil.example/org/repo/pull/42' }),
    );
    const badHost = await request(app).get(`${base}/42/discussion`);
    expect(badHost.status).toBe(400);
    expect(badHost.body.code).toBe('invalid_pr_reference');
  });

  it('handles POST comments with strict mutate, cache invalidation, validation, host allowlist, and fail-closed runtimes', async () => {
    const cache = createWorkspacePrDiscussionCache();
    const {
      app,
      mutateCalls,
      fetchWorkspaceDiscussion,
      resolvePullRequestUrl,
      createComment,
      onPrMutated,
    } = createApp({
      runtimes: [primary, secondary, untrusted, closed],
      cache,
      isAllowedHost: async (host) => host === 'github.com',
    });
    const postC = (ws: string, body: Record<string, unknown>, q = '') =>
      request(app)
        .post(`/workspaces/${ws}/github/prs/42/comments${q}`)
        .send(body);

    const getD = (ws: string) =>
      request(app).get(`/workspaces/${ws}/github/prs/42/discussion`);
    expect(mutateCalls).toEqual([{ strict: true }]);
    expect((await getD('secondary')).status).toBe(200);
    const posted = await postC('secondary', {
      body: 'Thanks!\n\nLGTM.',
      repo: 'QwenLM/qwen-code',
    });
    expect(posted.status).toBe(201);
    expect(posted.body).toEqual({
      v: 1,
      workspaceCwd: secondary.workspaceCwd,
      prNumber: 42,
      comment: POSTED_COMMENT,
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
      PR_URL,
      secondary.workspaceCwd,
      expect.objectContaining({
        body: 'Thanks!\n\nLGTM.',
        env: secondary.env.effectiveEnv,
      }),
    );
    expect(onPrMutated).toHaveBeenCalledWith(secondary.workspaceCwd, 42);
    expect((await getD('secondary')).status).toBe(200);
    expect(fetchWorkspaceDiscussion).toHaveBeenCalledTimes(2);

    resolvePullRequestUrl.mockClear();
    createComment.mockClear();

    for (const [ws, body, status, codeOrErr, q] of [
      ['untrusted', { body: 'Hi' }, 403, undefined, ''],
      ['closed', { body: 'Hi' }, 503, undefined, ''],
      [
        'primary',
        { body: 'Hi', unexpected: true },
        400,
        'invalid_pr_action',
        '',
      ],
      ['primary', { body: '   ' }, 400, undefined, ''],
      ['primary', { body: 'hi\u0000there' }, 400, undefined, ''],
      [
        'primary',
        { body: 'Hi', repo: 'c/d' },
        400,
        'invalid_pr_reference',
        '?repo=a/b',
      ],
      [
        'primary',
        { body: 'Hi', repo: 'evil.example/org/repo' },
        400,
        'invalid_pr_reference',
        '',
      ],
      ['primary', { body: 'Hi', cwd: os.tmpdir() }, 400, 'invalid_cwd', ''],
    ] as const) {
      const r = await postC(ws, body, q);
      expect(r.status).toBe(status);
      if (codeOrErr) expect(r.body.code ?? r.body.error).toBe(codeOrErr);
    }
    expect(resolvePullRequestUrl).not.toHaveBeenCalled();
    expect(createComment).not.toHaveBeenCalled();

    resolvePullRequestUrl.mockResolvedValueOnce(
      okResolve({
        url: 'https://evil.example/org/repo/pull/42',
        host: 'evil.example',
      }),
    );
    const badResolved = await postC('primary', { body: 'Hi' });
    expect(badResolved.status).toBe(400);
    expect(badResolved.body.code).toBe('invalid_pr_reference');
    expect(createComment).not.toHaveBeenCalled();

    const subDir = path.join(primary.workspaceCwd, 'nested');
    fs.mkdirSync(subDir, { recursive: true });
    expect(
      (await postC('primary', { body: 'From subdir', cwd: subDir })).status,
    ).toBe(201);
    expect(createComment).toHaveBeenCalledWith(
      PR_URL,
      fs.realpathSync(subDir),
      expect.objectContaining({ body: 'From subdir' }),
    );

    // A resolved PR whose number differs from the request must never be written.
    const writesBefore = createComment.mock.calls.length;
    resolvePullRequestUrl.mockResolvedValueOnce(
      okResolve({ number: 43, url: PR_URL.replace('/42', '/43') }),
    );
    const mismatch = await postC('primary', { body: 'Hi' });
    expect(mismatch.status).not.toBe(201);
    expect(JSON.stringify(mismatch.body)).toContain('invalid pull request URL');
    expect(createComment.mock.calls.length).toBe(writesBefore);

    createComment.mockResolvedValueOnce({
      kind: 'error',
      reason: 'timed_out',
      message: 'gh timed out',
    });
    const tOut = await postC('primary', { body: 'Hi' });
    expect(tOut.status).toBe(503);
    expect(tOut.body).toMatchObject({
      code: 'github_timeout',
      retryable: false,
    });
  });
});
