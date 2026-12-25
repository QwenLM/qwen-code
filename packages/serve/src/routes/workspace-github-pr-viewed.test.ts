/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchGitHubPullRequestFiles,
  type FetchGitHubPullRequestFilesResult,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import type { FetchGitHubPullRequestViewedFilesResult } from '@qwen-code/qwen-code-core/utils/github-pr-viewed-files.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  WORKSPACE_GITHUB_PR_VIEWED_FILES_CAPABILITY,
  createPrNodeIdCache,
  registerWorkspaceGitHubPrViewedRoutes,
  type WorkspaceGitHubPrViewedRouteDeps,
} from './workspace-github-pr-viewed.js';
import {
  singleFileFilesResult,
  viewedFilesResult,
  VIEWED_TEST_HEAD_SHA,
} from './workspace-github-pr-viewed.test-helper.js';
import { registerWorkspaceQualifiedGitHubPrsRoutes } from './workspace-github-prs.js';
import { makeRuntime as makeBaseRuntime } from './workspace-github-pr-decision.test-helper.js';
vi.mock(
  '@qwen-code/qwen-code-core/utils/github-prs.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
    >()),
    fetchGitHubPullRequestFiles: vi.fn(),
  }),
);
const fetchGitHubPullRequestFilesMock = vi.mocked(fetchGitHubPullRequestFiles);
const HEAD_SHA = VIEWED_TEST_HEAD_SHA;
const OTHER_SHA = 'b'.repeat(40);
const viewedOk = (prNodeId: string, path = 'src/a.ts') => ({
  kind: 'ok' as const,
  path,
  viewed: true,
  viewedState: 'VIEWED' as const,
  prNodeId,
});
const makeRuntime = (
  workspaceId: string,
  workspaceCwd: string,
  trusted: boolean,
  options?: {
    env?: Record<string, string | undefined>;
    generationGuard?: ReturnType<typeof createWorkspaceGenerationGuard>;
  },
) =>
  makeBaseRuntime(workspaceCwd, {
    workspaceId,
    primary: workspaceId === 'primary',
    trusted,
    ...options,
    env: options?.env ?? {},
  });
function makeRegistry(runtimes: WorkspaceRuntime[]): WorkspaceRegistry {
  return createWorkspaceRegistry(runtimes);
}
function makeApp(overrides?: {
  runtimes?: WorkspaceRuntime[];
  deps?: Partial<WorkspaceGitHubPrViewedRouteDeps>;
  fetchViewedFiles?: NonNullable<
    Parameters<
      typeof registerWorkspaceQualifiedGitHubPrsRoutes
    >[1]['fetchViewedFiles']
  >;
  viewedFilesEnrichmentBudgetMs?: number;
  cacheTtlMs?: number;
  filesCacheTtlMs?: number;
  filesStaleTtlMs?: number;
  now?: () => number;
}) {
  const app = express();
  app.use(express.json());
  const runtimes = overrides?.runtimes ?? [
    makeRuntime('primary', '/work/main', true),
    makeRuntime('untrusted', '/work/untrusted', false),
  ];
  const workspaceRegistry = makeRegistry(runtimes);
  const prNodeIdCache = overrides?.deps?.prNodeIdCache ?? createPrNodeIdCache();
  const mutateCalls: Array<{ strict?: boolean } | undefined> = [];
  const mutate = (opts?: { strict?: boolean }) => {
    mutateCalls.push(opts);
    return (
      _req: express.Request,
      _res: express.Response,
      next: express.NextFunction,
    ) => next();
  };
  const { invalidatePrFiles, latestFilesRepoScope, filesReadScopesFor } =
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry,
      sendBridgeError,
      mutate,
      fetchViewedFiles: overrides?.fetchViewedFiles,
      viewedFilesEnrichmentBudgetMs: overrides?.viewedFilesEnrichmentBudgetMs,
      cacheTtlMs: overrides?.cacheTtlMs,
      filesCacheTtlMs: overrides?.filesCacheTtlMs,
      filesStaleTtlMs: overrides?.filesStaleTtlMs,
      now: overrides?.now,
      isAllowedHost: overrides?.deps?.isAllowedHost,
      resolvePullRequestUrl: overrides?.deps?.resolvePullRequestUrl,
      onViewedFilesResolved: (entry) => {
        prNodeIdCache.set(
          entry.rootKey,
          entry.envFingerprint,
          entry.repo,
          entry.prNumber,
          {
            url: entry.url,
            host: entry.host,
            prNodeId: entry.prNodeId,
          },
        );
      },
    });
  registerWorkspaceGitHubPrViewedRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
    mutate,
    prNodeIdCache,
    latestFilesRepoScope,
    filesReadScopesFor,
    onPrViewedMutated: (cwd, prNumber) => invalidatePrFiles(cwd, prNumber),
    resolvePrNodeId: vi.fn().mockResolvedValue({
      kind: 'ok',
      prNodeId: 'PR_kwDO42',
    }),
    ...overrides?.deps,
  });
  return {
    app,
    prNodeIdCache,
    mutateCalls,
    workspaceRegistry,
    invalidatePrFiles,
  };
}
const getWorkspaceFiles = (
  app: express.Express,
  workspace = 'primary',
  number = 42,
) => request(app).get(`/workspaces/${workspace}/github/prs/${number}/files`);
describe('workspace GitHub PR viewed files routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  it('exports the expected capability constant', () => {
    expect(WORKSPACE_GITHUB_PR_VIEWED_FILES_CAPABILITY).toBe(
      'workspace_github_pr_viewed_files',
    );
  });
  it('enriches GET /files with viewedState & prNodeId, strips internal prUrl, and warms prNodeIdCache', async () => {
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'ok',
      files: {
        files: [
          { path: 'src/a.ts', additions: 10, deletions: 2 },
          { path: 'src/b.ts', additions: 4, deletions: 1 },
        ],
        hiddenCount: 0,
        additions: 14,
        deletions: 3,
        headSha: HEAD_SHA,
        prUrl: 'https://github.com/org/repo/pull/42',
      },
    } satisfies FetchGitHubPullRequestFilesResult);
    const fetchViewedFiles = vi.fn().mockResolvedValue({
      kind: 'ok',
      snapshot: {
        prNodeId: 'PR_kwDO42',
        url: 'https://github.com/org/repo/pull/42',
        headSha: HEAD_SHA,
        files: [
          { path: 'src/a.ts', viewedState: 'VIEWED' },
          { path: 'src/b.ts', viewedState: 'DISMISSED' },
        ],
        truncated: false,
      },
    });
    const resolvePullRequestUrl = vi.fn();
    const setFileViewedState = vi
      .fn()
      .mockResolvedValue(viewedOk('PR_kwDO42', 'src/b.ts'));
    const isAllowedHost = vi.fn().mockResolvedValue(true);
    const { app, mutateCalls } = makeApp({
      fetchViewedFiles,
      deps: {
        resolvePullRequestUrl,
        setFileViewedState,
        isAllowedHost,
      },
    });
    const filesRes = await getWorkspaceFiles(app);
    expect(filesRes.status).toBe(200);
    expect(filesRes.body).toEqual({
      v: 1,
      workspaceCwd: '/work/main',
      available: true,
      files: [
        {
          path: 'src/a.ts',
          additions: 10,
          deletions: 2,
          viewedState: 'VIEWED',
        },
        {
          path: 'src/b.ts',
          additions: 4,
          deletions: 1,
          viewedState: 'DISMISSED',
        },
      ],
      hiddenCount: 0,
      additions: 14,
      deletions: 3,
      headSha: HEAD_SHA,
      prNodeId: 'PR_kwDO42',
      viewedStateStatus: 'available',
    });
    expect(filesRes.body).not.toHaveProperty('prUrl');
    const postRes = await request(app)
      .post('/workspaces/primary/github/prs/42/files/viewed')
      .send({ path: 'src/b.ts', viewed: true });
    expect(postRes.status).toBe(200);
    expect(postRes.body).toEqual({
      v: 1,
      workspaceCwd: '/work/main',
      prNumber: 42,
      prNodeId: 'PR_kwDO42',
      path: 'src/b.ts',
      viewed: true,
      viewedState: 'VIEWED',
    });
    expect(resolvePullRequestUrl).not.toHaveBeenCalled();
    expect(setFileViewedState).toHaveBeenCalledWith(
      'https://github.com/org/repo/pull/42',
      '/work/main',
      {
        path: 'src/b.ts',
        viewed: true,
        prNodeId: 'PR_kwDO42',
        env: {},
      },
    );
    expect(mutateCalls).toContainEqual({ strict: true });
  });
  it('does not let a superseded generation viewed lookup overwrite a newer PR node id', async () => {
    fetchGitHubPullRequestFilesMock
      .mockResolvedValueOnce(
        singleFileFilesResult('https://github.com/org/a/pull/42'),
      )
      .mockResolvedValueOnce(
        singleFileFilesResult('https://github.com/org/b/pull/42'),
      );
    let resolveOldViewed!: (v: FetchGitHubPullRequestViewedFilesResult) => void;
    const fetchViewedFiles = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<FetchGitHubPullRequestViewedFilesResult>((resolve) => {
            resolveOldViewed = resolve;
          }),
      )
      .mockResolvedValueOnce(
        viewedFilesResult('PR_kwDOB', 'https://github.com/org/b/pull/42'),
      );
    const setFileViewedState = vi
      .fn()
      .mockResolvedValue(viewedOk('PR_kwDOB', 'src/a.ts'));
    const resolvePullRequestUrl = vi.fn();
    const { app, workspaceRegistry } = makeApp({
      fetchViewedFiles,
      deps: { setFileViewedState, resolvePullRequestUrl },
    });
    const oldPromise = request(app)
      .get('/workspaces/primary/github/prs/42/files')
      .then((res) => res)
      .catch(() => undefined);
    await vi.waitFor(() => expect(fetchViewedFiles).toHaveBeenCalledTimes(1));
    const entry = workspaceRegistry.getEntryByWorkspaceId('primary')!;
    expect(workspaceRegistry.beginReplacement(entry, 'rev-b')).toBe(true);
    workspaceRegistry.activateReplacement(
      entry,
      makeRuntime('primary', '/work/main', true),
      'rev-b',
    );
    const fresh = await getWorkspaceFiles(app);
    expect(fresh.status).toBe(200);
    expect(fresh.body.prNodeId).toBe('PR_kwDOB');
    resolveOldViewed(
      viewedFilesResult('PR_kwDOA', 'https://github.com/org/a/pull/42'),
    );
    await oldPromise;
    const postRes = await request(app)
      .post('/workspaces/primary/github/prs/42/files/viewed')
      .send({ path: 'src/a.ts', viewed: true });
    expect(postRes.status).toBe(200);
    expect(resolvePullRequestUrl).not.toHaveBeenCalled();
    expect(setFileViewedState).toHaveBeenCalledWith(
      'https://github.com/org/b/pull/42',
      '/work/main',
      {
        path: 'src/a.ts',
        viewed: true,
        prNodeId: 'PR_kwDOB',
        env: {},
      },
    );
  });
  it('keeps files and viewed writes on the same PR after an in-place git remote switch', async () => {
    const repoDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'pr-viewed-swr-race-')),
    );
    try {
      execFileSync('git', ['init', '-q'], { cwd: repoDir });
      execFileSync(
        'git',
        ['remote', 'add', 'origin', 'https://github.com/org/a.git'],
        { cwd: repoDir },
      );
      fetchGitHubPullRequestFilesMock.mockImplementation(async () => {
        const remote = execFileSync('git', ['remote', 'get-url', 'origin'], {
          cwd: repoDir,
          encoding: 'utf8',
        }).trim();
        const match = /github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/.exec(remote);
        return singleFileFilesResult(
          `https://github.com/${match![1]}/${match![2]}/pull/42`,
        );
      });
      let clock = 10_000;
      let releaseOldViewed!: (
        v: FetchGitHubPullRequestViewedFilesResult,
      ) => void;
      const fetchViewedFiles = vi
        .fn()
        .mockResolvedValueOnce(
          viewedFilesResult('PR_kwDOA1', 'https://github.com/org/a/pull/42'),
        )
        .mockImplementationOnce(
          () =>
            new Promise<FetchGitHubPullRequestViewedFilesResult>((resolve) => {
              releaseOldViewed = resolve;
            }),
        )
        .mockResolvedValueOnce(
          viewedFilesResult('PR_kwDOB1', 'https://github.com/org/b/pull/42'),
        );
      const setFileViewedState = vi
        .fn()
        .mockResolvedValue(viewedOk('PR_kwDOB1', 'src/a.ts'));
      const resolvePullRequestUrl = vi.fn();
      const { app } = makeApp({
        runtimes: [makeRuntime('primary', repoDir, true)],
        fetchViewedFiles,
        deps: { setFileViewedState, resolvePullRequestUrl },
        cacheTtlMs: 30_000,
        filesCacheTtlMs: 30_000,
        filesStaleTtlMs: 300_000,
        now: () => clock,
      });
      const warm = await getWorkspaceFiles(app);
      expect(warm.status).toBe(200);
      expect(warm.body.prNodeId).toBe('PR_kwDOA1');
      clock = 45_000;
      const stale = await getWorkspaceFiles(app);
      expect(stale.status).toBe(200);
      expect(stale.body.prNodeId).toBe('PR_kwDOA1');
      await vi.waitFor(() => expect(fetchViewedFiles).toHaveBeenCalledTimes(2));
      execFileSync(
        'git',
        ['remote', 'set-url', 'origin', 'https://github.com/org/b.git'],
        { cwd: repoDir },
      );
      const stalePost = await request(app)
        .post('/workspaces/primary/github/prs/42/files/viewed')
        .send({ path: 'src/a.ts', viewed: true });
      expect(stalePost.status).toBe(409);
      expect(setFileViewedState).not.toHaveBeenCalled();
      const fresh = await request(app)
        .get('/workspaces/primary/github/prs/42/files')
        .set('If-None-Match', warm.headers['etag']!);
      expect(fresh.status).toBe(200);
      expect(fresh.headers['etag']).not.toBe(warm.headers['etag']);
      expect(fresh.body.prNodeId).toBe('PR_kwDOB1');
      expect(fetchViewedFiles).toHaveBeenCalledTimes(3);
      releaseOldViewed(
        viewedFilesResult('PR_kwDOA1', 'https://github.com/org/a/pull/42'),
      );
      await new Promise((resolve) => setImmediate(resolve));
      const legacyPost = await request(app)
        .post('/workspaces/primary/github/prs/42/files/viewed')
        .send({ path: 'src/a.ts', viewed: true });
      expect(legacyPost.status).toBe(409);
      expect(setFileViewedState).not.toHaveBeenCalled();
      const post = await request(app)
        .post('/workspaces/primary/github/prs/42/files/viewed')
        .send({
          path: 'src/a.ts',
          viewed: true,
          expectedPrNodeId: 'PR_kwDOB1',
        });
      expect(post.status).toBe(200);
      expect(resolvePullRequestUrl).not.toHaveBeenCalled();
      expect(setFileViewedState).toHaveBeenCalledWith(
        'https://github.com/org/b/pull/42',
        repoDir,
        {
          path: 'src/a.ts',
          viewed: true,
          prNodeId: 'PR_kwDOB1',
          env: {},
        },
      );
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
  it('degrades GET /files gracefully to viewedStateStatus=unavailable on viewed-state failure or headSha mismatch', async () => {
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'ok',
      files: {
        files: [{ path: 'src/a.ts', additions: 2, deletions: 0 }],
        hiddenCount: 0,
        additions: 2,
        deletions: 0,
        headSha: HEAD_SHA,
      },
    });
    const fetchViewedFiles = vi
      .fn()
      .mockResolvedValueOnce({
        kind: 'error',
        reason: 'rate_limited',
        message: 'rate limited',
      })
      .mockResolvedValueOnce({
        kind: 'ok',
        snapshot: {
          prNodeId: 'PR_kwDO42',
          url: 'https://github.com/org/repo/pull/42',
          headSha: OTHER_SHA,
          files: [{ path: 'src/a.ts', viewedState: 'DISMISSED' }],
          truncated: false,
        },
      });
    const { app } = makeApp({ fetchViewedFiles });
    const r1 = await getWorkspaceFiles(app);
    expect(r1.status).toBe(200);
    expect(r1.body.viewedStateStatus).toBe('unavailable');
    expect(r1.body.files[0]).toEqual({
      path: 'src/a.ts',
      additions: 2,
      deletions: 0,
    });
    const r2 = await getWorkspaceFiles(app);
    expect(r2.status).toBe(200);
    expect(r2.body.viewedStateStatus).toBe('unavailable');
    expect(r2.body.files[0].viewedState).toBeUndefined();
  });
  it('enforces workspace trust, unknown-workspace isolation, and closed generationGuard on POST /files/viewed', async () => {
    const guard = createWorkspaceGenerationGuard();
    guard.close();
    const setFileViewedState = vi.fn();
    const { app } = makeApp({
      runtimes: [
        makeRuntime('primary', '/work/main', true),
        makeRuntime('untrusted', '/work/untrusted', false),
        makeRuntime('closed', '/work/closed', true, { generationGuard: guard }),
      ],
      deps: { setFileViewedState },
    });
    const untrustedRes = await request(app)
      .post('/workspaces/untrusted/github/prs/42/files/viewed')
      .send({ path: 'src/a.ts', viewed: true });
    expect(untrustedRes.status).toBe(403);
    expect(untrustedRes.body.code).toBe('untrusted_workspace');
    const unknownRes = await request(app)
      .post('/workspaces/does-not-exist/github/prs/42/files/viewed')
      .send({ path: 'src/a.ts', viewed: true });
    expect(unknownRes.status).toBe(400);
    expect(unknownRes.body.code).toBe('workspace_mismatch');
    const closedRes = await request(app)
      .post('/workspaces/closed/github/prs/42/files/viewed')
      .send({ path: 'src/a.ts', viewed: true });
    expect(closedRes.status).toBe(503);
    expect(setFileViewedState).not.toHaveBeenCalled();
  });
  it('validates body keys strictly (rejecting client prNodeId/cwd/sessionId) and enforces host trust', async () => {
    const setFileViewedState = vi.fn().mockResolvedValue({
      kind: 'ok',
      path: 'src/a.ts',
      viewed: false,
      viewedState: 'UNVIEWED',
      prNodeId: 'PR_GHE_42',
    });
    const isAllowedHost = vi.fn(
      async (host: string) => host === 'ghe.corp.example',
    );
    const getRemoteWebUrl = vi
      .fn()
      .mockResolvedValue('https://ghe.corp.example/org/repo');
    const { app } = makeApp({
      deps: { setFileViewedState, isAllowedHost, getRemoteWebUrl },
    });
    for (const badBody of [
      { path: 'src/a.ts', viewed: true, prNodeId: 'PR_FORGED' },
      { path: 'src/a.ts', viewed: true, cwd: '/offline/worktree' },
      { path: 'src/a.ts', viewed: true, sessionId: 'sess-1' },
      { path: '', viewed: true },
      { path: 'src/a.ts', viewed: 'yes' },
      { path: 'src/a.ts', viewed: true, expectedPrNodeId: '   ' },
      { path: 'src/a.ts', viewed: true, expectedPrNodeId: 42 },
    ]) {
      const r = await request(app)
        .post('/workspaces/primary/github/prs/42/files/viewed')
        .send(badBody);
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('invalid_pr_action');
    }
    const badNum = await request(app)
      .post('/workspaces/primary/github/prs/0/files/viewed')
      .send({ path: 'src/a.ts', viewed: true });
    expect(badNum.status).toBe(400);
    expect(badNum.body.code).toBe('invalid_pr_number');
    const untrustedHost = await request(app)
      .post('/workspaces/primary/github/prs/42/files/viewed')
      .send({ path: 'src/a.ts', viewed: true, repo: 'evil.example/org/repo' });
    expect(untrustedHost.status).toBe(400);
    expect(untrustedHost.body.code).toBe('invalid_pr_reference');
    const hostlessOnGhe = await request(app)
      .post('/workspaces/primary/github/prs/42/files/viewed')
      .send({ path: 'src/a.ts', viewed: true, repo: 'org/repo' });
    expect(hostlessOnGhe.status).toBe(400);
    expect(hostlessOnGhe.body.code).toBe('invalid_pr_reference');
    const okGhe = await request(app)
      .post('/workspaces/primary/github/prs/42/files/viewed')
      .send({
        path: 'src/a.ts',
        viewed: false,
        repo: 'ghe.corp.example/org/repo',
      });
    expect(okGhe.status).toBe(200);
    expect(setFileViewedState).toHaveBeenCalledWith(
      'https://ghe.corp.example/org/repo/pull/42',
      '/work/main',
      { path: 'src/a.ts', viewed: false, prNodeId: 'PR_kwDO42', env: {} },
    );
  });
  it('evicts stale cached prNodeId on not_found and retries once with fresh resolution', async () => {
    const prNodeIdCache = createPrNodeIdCache();
    const resolvePullRequestUrl = vi.fn().mockResolvedValue({
      kind: 'ok',
      url: 'https://github.com/org/repo/pull/42',
      host: 'github.com',
      number: 42,
    });
    const setFileViewedState = vi
      .fn()
      .mockResolvedValueOnce({
        kind: 'error',
        reason: 'not_found',
        message: 'Could not resolve to a node',
      })
      .mockResolvedValueOnce(viewedOk('PR_FRESH_42', 'src/a.ts'));
    const isAllowedHost = vi.fn().mockResolvedValue(true);
    const { app } = makeApp({
      deps: {
        prNodeIdCache,
        resolvePullRequestUrl,
        setFileViewedState,
        isAllowedHost,
      },
    });
    fetchGitHubPullRequestFilesMock.mockResolvedValueOnce({
      kind: 'ok',
      files: {
        files: [{ path: 'src/a.ts', additions: 1, deletions: 0 }],
        hiddenCount: 0,
        additions: 1,
        deletions: 0,
        headSha: HEAD_SHA,
      },
    });
    const appWithWarmCache = makeApp({
      fetchViewedFiles: vi.fn().mockResolvedValue({
        kind: 'ok',
        snapshot: {
          prNodeId: 'PR_STALE_42',
          url: 'https://github.com/org/repo/pull/42',
          headSha: HEAD_SHA,
          files: [{ path: 'src/a.ts', viewedState: 'UNVIEWED' }],
          truncated: false,
        },
      }),
      deps: {
        prNodeIdCache,
        resolvePullRequestUrl,
        setFileViewedState,
        isAllowedHost,
      },
    }).app;
    await request(appWithWarmCache).get(
      '/workspaces/primary/github/prs/42/files',
    );
    const res = await request(app)
      .post('/workspaces/primary/github/prs/42/files/viewed')
      .send({ path: 'src/a.ts', viewed: true });
    expect(res.status).toBe(200);
    expect(res.body.prNodeId).toBe('PR_FRESH_42');
    expect(setFileViewedState).toHaveBeenCalledTimes(2);
    expect(resolvePullRequestUrl).toHaveBeenCalledTimes(1);
  });
  it('rejects repo conflicts and disallowed cached or freshly resolved hosts without mutating', async () => {
    const prNodeIdCache = createPrNodeIdCache();
    const setFileViewedState = vi
      .fn()
      .mockResolvedValue(viewedOk('PR_EVIL_42', 'src/a.ts'));
    const resolvePullRequestUrl = vi.fn().mockResolvedValue({
      kind: 'ok',
      url: 'https://evil.example/org/repo/pull/42',
      host: 'evil.example',
      number: 42,
    });
    const isAllowedHost = vi.fn(async (host: string) => host === 'github.com');
    fetchGitHubPullRequestFilesMock.mockResolvedValueOnce({
      kind: 'ok',
      files: {
        files: [{ path: 'src/a.ts', additions: 1, deletions: 0 }],
        hiddenCount: 0,
        additions: 1,
        deletions: 0,
        headSha: HEAD_SHA,
      },
    });
    const warmApp = makeApp({
      fetchViewedFiles: vi.fn().mockResolvedValue({
        kind: 'ok',
        snapshot: {
          prNodeId: 'PR_EVIL_42',
          url: 'https://evil.example/org/repo/pull/42',
          headSha: HEAD_SHA,
          files: [{ path: 'src/a.ts', viewedState: 'UNVIEWED' }],
          truncated: false,
        },
      }),
      deps: {
        prNodeIdCache,
        resolvePullRequestUrl,
        setFileViewedState,
        isAllowedHost,
      },
    }).app;
    await request(warmApp).get('/workspaces/primary/github/prs/42/files');
    const { app } = makeApp({
      deps: {
        prNodeIdCache,
        resolvePullRequestUrl,
        setFileViewedState,
        isAllowedHost,
      },
    });
    const conflict = await request(app)
      .post(
        '/workspaces/primary/github/prs/42/files/viewed?repo=QwenLM/qwen-code',
      )
      .send({
        path: 'src/a.ts',
        viewed: true,
        repo: 'other/repo',
      });
    expect(conflict.status).toBe(400);
    expect(conflict.body.code).toBe('invalid_pr_reference');
    const cachedDenied = await request(app)
      .post('/workspaces/primary/github/prs/42/files/viewed')
      .send({ path: 'src/a.ts', viewed: true });
    expect(cachedDenied.status).toBe(400);
    expect(cachedDenied.body.code).toBe('invalid_pr_reference');
    expect(resolvePullRequestUrl).not.toHaveBeenCalled();
    const freshDenied = await request(app)
      .post('/workspaces/primary/github/prs/42/files/viewed')
      .send({ path: 'src/a.ts', viewed: true });
    expect(freshDenied.status).toBe(400);
    expect(freshDenied.body.code).toBe('invalid_pr_reference');
    expect(resolvePullRequestUrl).toHaveBeenCalledTimes(1);
    expect(setFileViewedState).not.toHaveBeenCalled();
  });
  it('maps forbidden, unprocessable, rate_limited, timed_out, and network errors accurately', async () => {
    const cases = [
      { reason: 'forbidden', status: 403, code: 'pr_action_forbidden' },
      { reason: 'unprocessable', status: 422, code: 'pr_action_unprocessable' },
      {
        reason: 'rate_limited',
        status: 503,
        code: 'github_rate_limited',
        retryable: true,
      },
      {
        reason: 'timed_out',
        status: 503,
        code: 'github_timeout',
        retryable: false,
      },
      {
        reason: 'cli_unavailable',
        status: 502,
        code: 'github_cli_unavailable',
      },
      { reason: 'failed', status: 502, code: 'github_action_failed' },
    ] as const;
    for (const c of cases) {
      const { app } = makeApp({
        deps: {
          isAllowedHost: vi.fn().mockResolvedValue(true),
          setFileViewedState: vi.fn().mockResolvedValue({
            kind: 'error',
            reason: c.reason,
            message: `simulated ${c.reason}`,
          }),
        },
      });
      const res = await request(app)
        .post('/workspaces/primary/github/prs/42/files/viewed')
        .send({
          path: 'src/a.ts',
          viewed: true,
          repo: 'github.com/org/repo',
        });
      expect(res.status).toBe(c.status);
      expect(res.body.code).toBe(c.code);
      if ('retryable' in c) {
        expect(res.body.retryable).toBe(c.retryable);
      }
    }
  });
  it('keys warmed node IDs by the resolved read root so a nested repo cannot poison workspace-root writes', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-viewed-root-'));
    const nestedPath = path.join(root, 'nested');
    fs.mkdirSync(nestedPath);
    const nested = fs.realpathSync(nestedPath);
    try {
      fetchGitHubPullRequestFilesMock.mockReset();
      fetchGitHubPullRequestFilesMock.mockResolvedValue({
        kind: 'ok',
        files: {
          files: [{ path: 'README.md', additions: 1, deletions: 0 }],
          hiddenCount: 0,
          additions: 1,
          deletions: 0,
          headSha: HEAD_SHA,
        },
      });
      const fetchViewedFiles = vi.fn(async (readCwd: string) => ({
        kind: 'ok' as const,
        snapshot: {
          prNodeId: readCwd === nested ? 'PR_NESTED' : 'PR_PARENT',
          url: 'https://github.com/org/repo/pull/42',
          headSha: HEAD_SHA,
          files: [{ path: 'README.md', viewedState: 'UNVIEWED' as const }],
          truncated: false,
        },
      }));
      const setFileViewedState = vi
        .fn()
        .mockResolvedValue(viewedOk('PR_PARENT', 'README.md'));
      const { app } = makeApp({
        runtimes: [
          makeRuntime('primary', root, true),
          makeRuntime('untrusted', '/work/untrusted', false),
        ],
        fetchViewedFiles,
        deps: {
          setFileViewedState,
          isAllowedHost: vi.fn().mockResolvedValue(true),
        },
      });
      const parentRes = await getWorkspaceFiles(app);
      expect(parentRes.status).toBe(200);
      const nestedRes = await request(app).get(
        `/workspaces/primary/github/prs/42/files?cwd=${encodeURIComponent(nested)}`,
      );
      expect(nestedRes.status).toBe(200);
      expect(fetchViewedFiles).toHaveBeenCalledTimes(2);
      const postRes = await request(app)
        .post('/workspaces/primary/github/prs/42/files/viewed')
        .send({ path: 'README.md', viewed: true });
      expect(postRes.status).toBe(200);
      expect(setFileViewedState).toHaveBeenCalledWith(
        'https://github.com/org/repo/pull/42',
        root,
        expect.objectContaining({
          path: 'README.md',
          viewed: true,
          prNodeId: 'PR_PARENT',
        }),
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it('does not start the GitHub mutation when the workspace closes during node ID resolution', async () => {
    const guard = createWorkspaceGenerationGuard();
    const resolvePrNodeId = vi.fn(async () => {
      guard.close();
      return { kind: 'ok' as const, prNodeId: 'PR_LATE' };
    });
    const setFileViewedState = vi.fn();
    const { app } = makeApp({
      runtimes: [
        makeRuntime('primary', '/work/main', true, {
          generationGuard: guard,
        }),
        makeRuntime('untrusted', '/work/untrusted', false),
      ],
      deps: {
        resolvePrNodeId,
        setFileViewedState,
        isAllowedHost: vi.fn().mockResolvedValue(true),
      },
    });
    const res = await request(app)
      .post('/workspaces/primary/github/prs/42/files/viewed')
      .send({
        path: 'src/a.ts',
        viewed: true,
        repo: 'github.com/org/repo',
      });
    expect(res.status).toBe(503);
    expect(resolvePrNodeId).toHaveBeenCalledTimes(1);
    expect(setFileViewedState).not.toHaveBeenCalled();
  });
  it('aborts optional viewed-state enrichment at its deadline and returns the base file list', async () => {
    fetchGitHubPullRequestFilesMock.mockReset();
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'ok',
      files: {
        files: [{ path: 'src/a.ts', additions: 10, deletions: 2 }],
        hiddenCount: 0,
        additions: 10,
        deletions: 2,
        headSha: HEAD_SHA,
      },
    });
    let seenSignal: AbortSignal | undefined;
    const fetchViewedFiles = vi.fn(
      (_cwd: string, _number: number, options?: { signal?: AbortSignal }) => {
        seenSignal = options?.signal;
        return new Promise<never>(() => undefined);
      },
    );
    const { app } = makeApp({
      fetchViewedFiles,
      viewedFilesEnrichmentBudgetMs: 60,
    });
    const startedAt = Date.now();
    const res = await getWorkspaceFiles(app);
    expect(res.status).toBe(200);
    expect(res.body.viewedStateStatus).toBe('unavailable');
    expect(res.body.files).toEqual([
      { path: 'src/a.ts', additions: 10, deletions: 2 },
    ]);
    expect(seenSignal?.aborted).toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(1500);
  });
  it('skips optional viewed-state enrichment when the base file read already used the budget', async () => {
    fetchGitHubPullRequestFilesMock.mockReset();
    fetchGitHubPullRequestFilesMock.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return {
        kind: 'ok',
        files: {
          files: [{ path: 'src/a.ts', additions: 10, deletions: 2 }],
          hiddenCount: 0,
          additions: 10,
          deletions: 2,
          headSha: HEAD_SHA,
        },
      };
    });
    const fetchViewedFiles = vi.fn();
    const { app } = makeApp({
      fetchViewedFiles,
      viewedFilesEnrichmentBudgetMs: 40,
    });
    const res = await getWorkspaceFiles(app);
    expect(res.status).toBe(200);
    expect(res.body.viewedStateStatus).toBe('unavailable');
    expect(fetchViewedFiles).not.toHaveBeenCalled();
  });
  it('writes implicit viewed files for hidden config/explicit reads and rejects hidden-config switches', async () => {
    const repoDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'pr-viewed-scope-same-repo-')),
    );
    try {
      const cfg = (name: string) =>
        `[remote "origin"]\n\turl = https://github.com/org/${name}.git\n`;
      const configPath = path.join(repoDir, '.git', 'config');
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fetchGitHubPullRequestFilesMock.mockReset();
      const resolvePullRequestUrl = vi.fn(async () => {
        const match = /https:\/\/([^/]+)\/org\/([a-z]+)/.exec(
          fs.readFileSync(configPath, 'utf8'),
        )!;
        return {
          kind: 'ok' as const,
          url: `https://${match[1]}/org/${match[2]}/pull/42`,
          host: match[1],
          number: 42,
          state: 'open' as const,
        };
      });
      const okViewed = vi
        .fn()
        .mockResolvedValue(viewedOk('PR_kwDO42', 'src/a.ts'));
      const makeStepApp = () =>
        makeApp({
          runtimes: [makeRuntime('primary', repoDir, true)],
          fetchViewedFiles: vi.fn().mockResolvedValue({
            kind: 'error',
            reason: 'failed',
            message: 'unavailable',
          }),
          deps: { setFileViewedState: okViewed, resolvePullRequestUrl },
        }).app;
      const postOn = (targetApp: ReturnType<typeof makeStepApp>) =>
        request(targetApp)
          .post('/workspaces/primary/github/prs/42/files/viewed')
          .send({ path: 'src/a.ts', viewed: true });
      const readFiles = async (
        targetApp: ReturnType<typeof makeStepApp>,
        name: string,
        query = '',
      ) => {
        fetchGitHubPullRequestFilesMock.mockResolvedValueOnce(
          singleFileFilesResult(`https://github.com/org/${name}/pull/42`),
        );
        return (
          await request(targetApp).get(
            `/workspaces/primary/github/prs/42/files${query}`,
          )
        ).status;
      };
      const app = makeStepApp();
      const post = () => postOn(app);
      const hiddenCfg = (name: string) =>
        `${cfg(name)}[include]\n\tpath = extra.inc\n`;
      fs.writeFileSync(configPath, hiddenCfg('a'));
      expect(await readFiles(app, 'a')).toBe(200);
      fs.writeFileSync(configPath, hiddenCfg('b'));
      expect((await post()).status).toBe(409);
      fs.writeFileSync(configPath, cfg('b'));
      expect((await post()).status).toBe(409);
      expect(okViewed).not.toHaveBeenCalled();
      const ambiguousApp = makeStepApp();
      fs.writeFileSync(configPath, hiddenCfg('a'));
      expect(await readFiles(ambiguousApp, 'a')).toBe(200);
      fs.writeFileSync(configPath, hiddenCfg('b'));
      expect(await readFiles(ambiguousApp, 'b')).toBe(200);
      expect((await postOn(ambiguousApp)).status).toBe(409);
      expect(okViewed).not.toHaveBeenCalled();
      const mixedApp = makeStepApp();
      fs.writeFileSync(configPath, hiddenCfg('a'));
      expect(await readFiles(mixedApp, 'a')).toBe(200);
      fs.writeFileSync(configPath, cfg('b'));
      expect(await readFiles(mixedApp, 'b')).toBe(200);
      expect((await postOn(mixedApp)).status).toBe(409);
      expect(okViewed).not.toHaveBeenCalled();
      const steps = [
        { config: hiddenCfg('a'), repo: 'a' },
        { config: hiddenCfg('b'), repo: 'b' },
        { config: cfg('a'), repo: 'a', query: '?repo=org%2Fa' },
      ];
      for (const step of steps) {
        fs.writeFileSync(configPath, step.config);
        const url = `https://github.com/org/${step.repo}/pull/42`;
        const stepApp = makeStepApp();
        expect(await readFiles(stepApp, step.repo, step.query)).toBe(200);
        expect((await postOn(stepApp)).status).toBe(200);
        expect(okViewed).toHaveBeenLastCalledWith(
          url,
          repoDir,
          expect.objectContaining({ prNodeId: 'PR_kwDO42' }),
        );
      }
      const hostApp = makeStepApp();
      fs.writeFileSync(configPath, cfg('a'));
      expect(await readFiles(hostApp, 'a', '?repo=org%2Fa')).toBe(200);
      fs.writeFileSync(
        configPath,
        '[remote "origin"]\n\turl = https://ghe.example.com/org/a.git\n',
      );
      expect((await postOn(hostApp)).status).toBe(409);
      expect(okViewed).toHaveBeenCalledTimes(3);
      okViewed.mockClear();
      const explicitBApp = makeStepApp();
      fs.writeFileSync(configPath, hiddenCfg('a'));
      expect(await readFiles(explicitBApp, 'a')).toBe(200);
      expect(await readFiles(explicitBApp, 'b', '?repo=org%2Fb')).toBe(200);
      expect((await postOn(explicitBApp)).status).toBe(200);
      expect(okViewed).toHaveBeenCalledWith(
        'https://github.com/org/a/pull/42',
        repoDir,
        expect.objectContaining({ prNodeId: 'PR_kwDO42' }),
      );
      okViewed.mockClear();
      fs.writeFileSync(configPath, hiddenCfg('b'));
      fetchGitHubPullRequestFilesMock.mockResolvedValue(
        singleFileFilesResult('https://github.com/org/b/pull/42'),
      );
      for (let i = 0; i < 64; i += 1) {
        expect((await getWorkspaceFiles(explicitBApp)).status).toBe(200);
      }
      expect((await postOn(explicitBApp)).status).toBe(409);
      expect(okViewed).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
  it('ignores a cached node ID URL for another pull request number', async () => {
    const repoDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'pr-viewed-cached-number-')),
    );
    try {
      const configPath = path.join(repoDir, '.git', 'config');
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(
        configPath,
        '[remote "origin"]\n\turl = https://github.com/org/a.git\n',
      );
      const filesUrl = 'https://github.com/org/a/pull/42';
      fetchGitHubPullRequestFilesMock.mockReset();
      fetchGitHubPullRequestFilesMock.mockResolvedValue(
        singleFileFilesResult(filesUrl),
      );
      const resolvePullRequestUrl = vi.fn().mockResolvedValue({
        kind: 'ok',
        url: filesUrl,
        host: 'github.com',
        number: 42,
        state: 'open',
      });
      const setFileViewedState = vi
        .fn()
        .mockResolvedValue(viewedOk('PR_RIGHT', 'src/a.ts'));
      const { app } = makeApp({
        runtimes: [makeRuntime('primary', repoDir, true)],
        fetchViewedFiles: vi
          .fn()
          .mockResolvedValue(
            viewedFilesResult('PR_WRONG', 'https://github.com/org/a/pull/43'),
          ),
        deps: { resolvePullRequestUrl, setFileViewedState },
      });
      expect(
        (await request(app).get('/workspaces/primary/github/prs/42/files'))
          .status,
      ).toBe(200);
      const post = () =>
        request(app)
          .post('/workspaces/primary/github/prs/42/files/viewed')
          .send({ path: 'src/a.ts', viewed: true });
      expect((await post()).status).toBe(200);
      expect(resolvePullRequestUrl).toHaveBeenCalledTimes(1);
      expect(setFileViewedState).toHaveBeenLastCalledWith(
        filesUrl,
        repoDir,
        expect.objectContaining({ prNodeId: 'PR_kwDO42' }),
      );
      expect((await post()).status).toBe(200);
      expect(resolvePullRequestUrl).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
  it('isolates implicit viewed writes with expectedPrNodeId across clients and shared reads', async () => {
    const repoDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'pr-viewed-expected-node-')),
    );
    try {
      const configPath = path.join(repoDir, '.git', 'config');
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      let remote = 'a';
      const setRemote = (name: string) => {
        remote = name;
        fs.writeFileSync(
          configPath,
          `[remote "origin"]\n\turl = https://github.com/org/${name}.git\n`,
        );
      };
      const repoName = (repo: string | undefined) =>
        repo?.endsWith('/b') ? 'b' : remote;
      setRemote('a');
      fetchGitHubPullRequestFilesMock.mockReset();
      fetchGitHubPullRequestFilesMock.mockImplementation(
        async (_cwd, _number, _env, repo) => {
          const name = repoName(repo);
          return singleFileFilesResult(
            `https://github.com/org/${name}/pull/42`,
          );
        },
      );
      let node43: string[] = [];
      const fetchViewedFiles = vi.fn(async (_cwd, number, options) => {
        const name = repoName(options?.repo);
        return viewedFilesResult(
          number === 43 ? node43.shift()! : `PR_${name.toUpperCase()}`,
          `https://github.com/org/${name}/pull/${number}`,
        );
      });
      const setFileViewedState = vi
        .fn()
        .mockResolvedValue(viewedOk('PR_A', 'src/a.ts'));
      const resolvePullRequestUrl = vi.fn();
      const { app } = makeApp({
        runtimes: [makeRuntime('primary', repoDir, true)],
        fetchViewedFiles,
        deps: {
          setFileViewedState,
          resolvePullRequestUrl,
          resolvePrNodeId: vi.fn().mockResolvedValue({
            kind: 'ok',
            prNodeId: 'PR_A2',
          }),
        },
      });
      const getFiles = (qs = '', number = 42) =>
        request(app).get(`/workspaces/primary/github/prs/${number}/files${qs}`);
      const post = (expectedPrNodeId?: string, number = 42) =>
        request(app)
          .post(`/workspaces/primary/github/prs/${number}/files/viewed`)
          .send({
            path: 'src/a.ts',
            viewed: true,
            ...(expectedPrNodeId ? { expectedPrNodeId } : {}),
          });
      expect((await getFiles()).body.prNodeId).toBe('PR_A');
      expect((await getFiles('?repo=github.com%2Forg%2Fb')).body.prNodeId).toBe(
        'PR_B',
      );
      expect((await post()).status).toBe(200);
      setFileViewedState.mockClear();
      setRemote('b');
      expect((await post()).status).toBe(409);
      expect(setFileViewedState).not.toHaveBeenCalled();
      expect((await getFiles()).body.prNodeId).toBe('PR_B');
      expect((await post('PR_A')).status).toBe(409);
      expect(setFileViewedState).not.toHaveBeenCalled();
      setRemote('a');
      expect((await getFiles('?repo=github.com%2Forg%2Fb')).body.prNodeId).toBe(
        'PR_B',
      );
      expect((await post('PR_A')).status).toBe(200);
      expect(resolvePullRequestUrl).not.toHaveBeenCalled();
      expect(setFileViewedState).toHaveBeenCalledWith(
        'https://github.com/org/a/pull/42',
        repoDir,
        expect.objectContaining({ prNodeId: 'PR_A' }),
      );
      fs.writeFileSync(
        configPath,
        '[remote "origin"]\n\turl = https://github.com/org/a.git\n[include]\n\tpath = extra.inc\n',
      );
      resolvePullRequestUrl.mockResolvedValue({
        kind: 'ok',
        url: 'https://github.com/org/a/pull/43',
        host: 'github.com',
        number: 43,
        state: 'open',
      });
      node43 = ['PR_A1', 'PR_A2'];
      fetchGitHubPullRequestFilesMock.mockResolvedValue(
        singleFileFilesResult('https://github.com/org/a/pull/43'),
      );
      const first43 = await getFiles('', 43);
      const second43 = await getFiles('?refresh=1', 43);
      expect(first43.body.prNodeId).toBe('PR_A1');
      expect(second43.body.prNodeId).toBe('PR_A2');
      setFileViewedState.mockClear();
      expect((await post(undefined, 43)).status).toBe(409);
      expect(setFileViewedState).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
  it('rechecks the repository when files or viewed-state reads fail after a switch', async () => {
    const repoDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'pr-viewed-query-failure-')),
    );
    try {
      const configPath = path.join(repoDir, '.git', 'config');
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      const origin = (name: string) =>
        `[remote "origin"]\n\turl = https://github.com/org/${name}.git\n`;
      const makeQueryApp = (
        fetchViewedFiles: ReturnType<typeof vi.fn>,
        viewedFilesEnrichmentBudgetMs?: number,
      ) =>
        makeApp({
          runtimes: [makeRuntime('primary', repoDir, true)],
          fetchViewedFiles: fetchViewedFiles as never,
          viewedFilesEnrichmentBudgetMs,
        }).app;
      fetchGitHubPullRequestFilesMock.mockReset();
      fetchGitHubPullRequestFilesMock.mockResolvedValue(
        singleFileFilesResult('https://github.com/org/a/pull/42'),
      );
      fs.writeFileSync(configPath, origin('a'));
      const failed = await getWorkspaceFiles(
        makeQueryApp(
          vi.fn(async () => {
            fs.writeFileSync(configPath, origin('b'));
            return {
              kind: 'error' as const,
              reason: 'failed' as const,
              message: 'boom',
            };
          }),
        ),
      );
      expect(failed.status).toBe(409);
      expect(failed.body.code).toBe('github_repository_changed');
      fs.writeFileSync(configPath, origin('a'));
      const degraded = await getWorkspaceFiles(
        makeQueryApp(
          vi.fn().mockResolvedValue({
            kind: 'error' as const,
            reason: 'failed' as const,
            message: 'boom',
          }),
        ),
      );
      expect(degraded.status).toBe(200);
      expect(degraded.body.viewedStateStatus).toBe('unavailable');
      fs.writeFileSync(configPath, origin('a'));
      const timedOut = await getWorkspaceFiles(
        makeQueryApp(
          vi.fn(() => {
            fs.writeFileSync(configPath, origin('b'));
            return new Promise(() => {});
          }),
          25,
        ),
      );
      expect(timedOut.status).toBe(409);
      expect(timedOut.body.code).toBe('github_repository_changed');
      fs.writeFileSync(configPath, origin('a'));
      fetchGitHubPullRequestFilesMock.mockImplementationOnce(async () => {
        fs.writeFileSync(configPath, origin('b'));
        return { kind: 'failed' as const, message: 'boom', gitRoot: repoDir };
      });
      const baseFailed = await getWorkspaceFiles(makeQueryApp(vi.fn()));
      expect(baseFailed.status).toBe(409);
      expect(baseFailed.body.code).toBe('github_repository_changed');
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
  it('rechecks hidden-config include scopes through gh on files reads', async () => {
    const repoDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'pr-viewed-hidden-query-')),
    );
    try {
      const configPath = path.join(repoDir, '.git', 'config');
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      const hidden = (name: string) =>
        `[remote "origin"]\n\turl = https://github.com/org/${name}.git\n[include]\n\tpath = extra.inc\n`;
      const resolvePullRequestUrl = vi.fn(async () => {
        const name = /org\/([a-z]+)\.git/.exec(
          fs.readFileSync(configPath, 'utf8'),
        )![1]!;
        return {
          kind: 'ok' as const,
          url: `https://github.com/org/${name}/pull/42`,
          host: 'github.com',
          number: 42,
          state: 'open' as const,
        };
      });
      const makeHiddenApp = (
        fetchViewedFiles = vi.fn().mockResolvedValue({
          kind: 'error' as const,
          reason: 'failed' as const,
          message: 'unavailable',
        }),
        viewedFilesEnrichmentBudgetMs?: number,
      ) =>
        makeApp({
          runtimes: [makeRuntime('primary', repoDir, true)],
          fetchViewedFiles,
          viewedFilesEnrichmentBudgetMs,
          deps: { resolvePullRequestUrl },
        }).app;
      const fileA = singleFileFilesResult('https://github.com/org/a/pull/42');
      const viewedA = viewedFilesResult(
        'PR_A',
        'https://github.com/org/a/pull/42',
      );
      fetchGitHubPullRequestFilesMock.mockReset();
      fs.writeFileSync(configPath, hidden('a'));
      fetchGitHubPullRequestFilesMock.mockResolvedValue(fileA);
      const okRes = await getWorkspaceFiles(makeHiddenApp());
      expect(okRes.status).toBe(200);
      expect(okRes.body.viewedStateStatus).toBe('unavailable');
      const baseSwitch = await getWorkspaceFiles(
        (() => {
          fetchGitHubPullRequestFilesMock.mockImplementationOnce(async () => {
            fs.writeFileSync(configPath, hidden('b'));
            return fileA;
          });
          return makeHiddenApp(undefined, 0);
        })(),
      );
      expect(baseSwitch.status).toBe(409);
      expect(baseSwitch.body.code).toBe('github_repository_changed');
      fs.writeFileSync(configPath, hidden('a'));
      const viewedSwitch = await getWorkspaceFiles(
        makeHiddenApp(
          vi.fn(async () => {
            fs.writeFileSync(configPath, hidden('b'));
            return viewedA;
          }),
        ),
      );
      expect(viewedSwitch.status).toBe(409);
      expect(viewedSwitch.body.code).toBe('github_repository_changed');
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
