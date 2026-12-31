/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchGitHubPullRequests } from '@qwen-code/qwen-code-core/utils/github-prs.js';
import type { FetchGitHubPullRequestsResult } from '@qwen-code/qwen-code-core/utils/github-prs.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceQualifiedGitHubPrsRoutes } from './workspace-github-prs.js';

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-prs.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
    >()),
    fetchGitHubPullRequests: vi.fn(),
  }),
);

vi.mock('@qwen-code/qwen-code-core/utils/debugLogger.js', () => ({
  createDebugLogger: () => ({ debug: vi.fn(), warn: vi.fn() }),
}));

const fetchGitHubPullRequestsMock = vi.mocked(fetchGitHubPullRequests);

const passthroughMutate = () =>
  ((_req: unknown, _res: unknown, next: () => void) => next()) as never;

function runtime(workspaceId: string, workspaceCwd: string): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: workspaceId === 'primary',
    trusted: true,
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}

function mount(deps: { cacheTtlMs?: number; maxCacheEntries?: number } = {}) {
  const app = express();
  registerWorkspaceQualifiedGitHubPrsRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry([
      runtime('primary', '/work/main'),
    ]),
    sendBridgeError,
    mutate: passthroughMutate,
    ...deps,
  });
  return app;
}

const PR = {
  number: 42,
  title: 'Add a thing',
  url: 'https://github.com/o/r/pull/42',
  author: 'octocat',
  headRefName: 'feat/thing',
  state: 'open' as const,
  reviewDecision: 'approved' as const,
  checks: 'passing' as const,
  updatedAt: 1_700_000_000,
};

describe('GET /workspaces/:workspace/github/prs filtering, truncation, and bounded cache', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('forwards validated query filters and sets truncated:true when result hits effective limit', async () => {
    const prs = [
      { ...PR, number: 10 },
      { ...PR, number: 11 },
    ];
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: prs,
    });
    const app = mount({ cacheTtlMs: 60_000 });

    const response = await request(app).get(
      '/workspaces/primary/github/prs?state=merged&author=%40me&search=fix%20auth&limit=2',
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      v: 1,
      workspaceCwd: '/work/main',
      available: true,
      pullRequests: prs,
      fetchedAt: expect.any(Number),
      truncated: true,
      limit: 2,
    });
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledWith(
      '/work/main',
      undefined,
      {
        state: 'merged',
        author: '@me',
        search: 'fix auth',
        limit: 2,
        signal: expect.any(AbortSignal),
      },
    );
  });

  it.each([
    ['unknown state', 'state=draft'],
    ['empty state', 'state='],
    ['repeated state', 'state=open&state=closed'],
    ['flag-shaped author', 'author=--evil'],
    ['empty author', 'author='],
    ['repeated author', 'author=a&author=b'],
    ['leading dash search', 'search=-flag'],
    ['empty search', 'search='],
    ['control char search', 'search=foo%00bar'],
    ['overlong search', `search=${'a'.repeat(257)}`],
    ['repeated search', 'search=a&search=b'],
    ['limit zero', 'limit=0'],
    ['limit over cap', 'limit=101'],
    ['non-integer limit', 'limit=10.5'],
    ['non-numeric limit', 'limit=abc'],
    ['empty limit', 'limit='],
    ['repeated limit', 'limit=10&limit=20'],
  ])('rejects %s with 400 before invoking gh', async (_label, qs) => {
    const app = mount();
    const response = await request(app).get(
      `/workspaces/primary/github/prs?${qs}`,
    );
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      errorKind: 'parse_error',
      code: 'invalid_pr_list_query',
      status: 400,
    });
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
  });

  it('maps core invalid_query failures to 400 instead of 502', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'failed',
      reason: 'invalid_query',
      message: 'invalid pull request search filter',
      gitRoot: '/work/main',
    });
    const app = mount();

    const response = await request(app).get(
      '/workspaces/primary/github/prs?search=valid',
    );
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('invalid_pr_list_query');
  });

  it('keys cache separately by (state, author, search, limit) and evicts oldest past maxCacheEntries', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [PR],
    });
    const app = mount({ cacheTtlMs: 60_000, maxCacheEntries: 2 });

    await request(app).get('/workspaces/primary/github/prs?search=one');
    await request(app).get('/workspaces/primary/github/prs?search=two');
    await request(app).get('/workspaces/primary/github/prs?search=one');
    await request(app).get('/workspaces/primary/github/prs?search=two');
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);

    await request(app).get('/workspaces/primary/github/prs?search=three');
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(3);

    await request(app).get('/workspaces/primary/github/prs?search=two');
    await request(app).get('/workspaces/primary/github/prs?search=three');
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(3);

    await request(app).get('/workspaces/primary/github/prs?search=one');
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(4);
  });

  it('keys cache separately by state, author, and limit for the same workspace', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [PR],
    });
    const app = mount({ cacheTtlMs: 60_000 });
    const urls = [
      '/workspaces/primary/github/prs',
      '/workspaces/primary/github/prs?state=merged',
      '/workspaces/primary/github/prs?author=%40me',
      '/workspaces/primary/github/prs?limit=60',
    ];
    for (const url of urls) {
      expect((await request(app).get(url)).status).toBe(200);
    }
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(4);
    for (const url of urls) {
      expect((await request(app).get(url)).status).toBe(200);
    }
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(4);
  });

  it('sweeps expired cache entries before evicting fresh ones at capacity', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      let resolveA!: (value: FetchGitHubPullRequestsResult) => void;
      let resolveB!: (value: FetchGitHubPullRequestsResult) => void;
      fetchGitHubPullRequestsMock
        .mockImplementationOnce(
          () =>
            new Promise<FetchGitHubPullRequestsResult>((resolve) => {
              resolveA = resolve;
            }),
        )
        .mockImplementationOnce(
          () =>
            new Promise<FetchGitHubPullRequestsResult>((resolve) => {
              resolveB = resolve;
            }),
        )
        .mockResolvedValue({ kind: 'ok', pullRequests: [PR] });
      const app = mount({ cacheTtlMs: 5_000, maxCacheEntries: 2 });

      const waitForCalls = async (count: number) => {
        for (let i = 0; i < 500; i += 1) {
          if (fetchGitHubPullRequestsMock.mock.calls.length >= count) return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error(`expected ${count} fetch calls`);
      };

      const pa = request(app)
        .get('/workspaces/primary/github/prs?search=a')
        .then((response) => response);
      await waitForCalls(1);
      const pb = request(app)
        .get('/workspaces/primary/github/prs?search=b')
        .then((response) => response);
      await waitForCalls(2);

      now = 1_001_000;
      resolveB({ kind: 'ok', pullRequests: [PR] });
      await pb;
      await new Promise((resolve) => setTimeout(resolve, 0));

      now = 1_006_000;
      resolveA({ kind: 'ok', pullRequests: [PR] });
      await pa;
      await new Promise((resolve) => setTimeout(resolve, 0));

      now = 1_006_500;
      const resC = await request(app).get(
        '/workspaces/primary/github/prs?search=c',
      );
      expect(resC.status).toBe(200);
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(3);

      now = 1_007_000;
      const resA = await request(app).get(
        '/workspaces/primary/github/prs?search=a',
      );
      expect(resA.status).toBe(200);
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(3);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
