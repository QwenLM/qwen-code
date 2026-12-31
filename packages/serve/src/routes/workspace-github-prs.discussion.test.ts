/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchRemoteWebUrl } from '@qwen-code/qwen-code-core/utils/github-prs.js';
import {
  fetchGitHubPullRequestDiscussionSummary,
  type FetchGitHubPullRequestDiscussionSummaryResult,
  type GitHubPullRequestDiscussionSummary,
} from '@qwen-code/qwen-code-core/utils/github-pr-discussion-summary.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceQualifiedGitHubPrsRoutes } from './workspace-github-prs.js';

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-prs.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
    >()),
    fetchRemoteWebUrl: vi.fn(),
  }),
);

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-pr-discussion-summary.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/github-pr-discussion-summary.js')
    >()),
    fetchGitHubPullRequestDiscussionSummary: vi.fn(),
  }),
);

const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/utils/debugLogger.js', () => ({
  createDebugLogger: () => mockDebugLogger,
}));

const fetchDiscussionMock = vi.mocked(fetchGitHubPullRequestDiscussionSummary);
const fetchRemoteWebUrlMock = vi.mocked(fetchRemoteWebUrl);

const passthroughMutate = () =>
  ((_req: unknown, _res: unknown, next: () => void) => next()) as never;

function makeRuntime(
  workspaceId: string,
  workspaceCwd: string,
  trusted: boolean,
  opts?: {
    effectiveEnv?: Record<string, string | undefined>;
    generationGuard?: ReturnType<typeof createWorkspaceGenerationGuard>;
  },
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: workspaceId === 'primary',
    trusted,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      ...(opts?.effectiveEnv !== undefined
        ? { effectiveEnv: opts.effectiveEnv }
        : {}),
    },
    ...(opts?.generationGuard ? { generationGuard: opts.generationGuard } : {}),
    bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}

function makeRegistry(runtimes: WorkspaceRuntime[]): WorkspaceRegistry {
  return createWorkspaceRegistry(runtimes);
}

function makeDiscussion(
  overrides: Partial<GitHubPullRequestDiscussionSummary> = {},
): GitHubPullRequestDiscussionSummary {
  return {
    number: 42,
    title: 'Add PR discussion sheet',
    url: 'https://github.com/QwenLM/qwen-code/pull/42',
    state: 'open',
    headSha: '16cf5e301053',
    reviewDecision: 'changes_requested',
    observedAt: '2026-12-13T05:00:00Z',
    verificationReportWindowTruncated: false,
    unresolvedThreads: [],
    totalUnresolvedThreads: 0,
    unresolvedThreadsTruncated: false,
    unresolvedThreadsWindowTruncated: false,
    recentComments: [],
    recentCommentsTruncated: false,
    ...overrides,
  };
}

function mount(
  runtimes: WorkspaceRuntime[] = [makeRuntime('primary', '/work/main', true)],
  deps: { discussionCacheTtlMs?: number } = {},
) {
  const app = express();
  registerWorkspaceQualifiedGitHubPrsRoutes(app, {
    workspaceRegistry: makeRegistry(runtimes),
    sendBridgeError,
    mutate: passthroughMutate,
    ...deps,
  });
  return app;
}

describe('GET /workspaces/:workspace/github/prs/:number/discussion-summary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchRemoteWebUrlMock.mockResolvedValue(undefined);
  });

  it('returns 200 with structured discussion and read headers', async () => {
    const discussion = makeDiscussion();
    fetchDiscussionMock.mockResolvedValue({ kind: 'ok', discussion });
    const app = mount();

    const res = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary?repo=QwenLM%2Fqwen-code',
    );

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.body).toEqual({
      v: 1,
      workspaceCwd: '/work/main',
      available: true,
      discussion,
    });
    expect(fetchDiscussionMock).toHaveBeenCalledWith(
      '/work/main',
      42,
      undefined,
      'QwenLM/qwen-code',
    );
  });

  it('serves weak ETags and answers matching conditional GETs with 304 from cache', async () => {
    const discussion = makeDiscussion();
    fetchDiscussionMock.mockResolvedValue({ kind: 'ok', discussion });
    const app = mount();

    const first = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary',
    );
    expect(first.status).toBe(200);
    const etag = first.headers['etag'] as string | undefined;
    expect(etag).toMatch(/^W\/"pr-[0-9a-f]{24}"$/);

    const second = await request(app)
      .get('/workspaces/primary/github/prs/42/discussion-summary')
      .set('If-None-Match', etag!);
    expect(second.status).toBe(304);
    expect(second.headers['etag']).toBe(etag);
    expect(fetchDiscussionMock).toHaveBeenCalledTimes(1);
  });

  it('fails closed on unknown workspace without falling back to primary', async () => {
    const app = mount([makeRuntime('primary', '/work/main', true)]);
    const res = await request(app).get(
      '/workspaces/unknown-ws/github/prs/42/discussion-summary',
    );
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('workspace_mismatch');
    expect(fetchDiscussionMock).not.toHaveBeenCalled();
  });

  it('rejects an untrusted workspace with 403 untrusted_workspace before invoking gh', async () => {
    const app = mount([
      makeRuntime('primary', '/work/main', true),
      makeRuntime('untrusted', '/work/untrusted', false),
    ]);
    const res = await request(app).get(
      '/workspaces/untrusted/github/prs/42/discussion-summary',
    );
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('untrusted_workspace');
    expect(fetchDiscussionMock).not.toHaveBeenCalled();
  });

  it('fails closed when runtime generationGuard is closed before work', async () => {
    const guard = createWorkspaceGenerationGuard();
    guard.close();
    const app = mount([
      makeRuntime('primary', '/work/main', true, { generationGuard: guard }),
    ]);

    const res = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary',
    );

    expect(res.status).toBe(503);
    expect(fetchDiscussionMock).not.toHaveBeenCalled();
  });

  it('fails closed when runtime generationGuard closes during host allowlist await', async () => {
    const guard = createWorkspaceGenerationGuard();
    fetchRemoteWebUrlMock.mockImplementation(async () => {
      guard.close();
      return 'https://ghe.example.com/QwenLM/qwen-code';
    });
    const app = mount([
      makeRuntime('primary', '/work/main', true, { generationGuard: guard }),
    ]);

    const res = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary?repo=ghe.example.com%2FQwenLM%2Fqwen-code',
    );

    expect(res.status).toBe(503);
    expect(fetchDiscussionMock).not.toHaveBeenCalled();
  });

  it('fails closed when runtime generationGuard closes while gh fetch is in flight', async () => {
    const guard = createWorkspaceGenerationGuard();
    fetchDiscussionMock.mockImplementation(async () => {
      guard.close();
      return { kind: 'ok', discussion: makeDiscussion() };
    });
    const app = mount([
      makeRuntime('primary', '/work/main', true, { generationGuard: guard }),
    ]);

    const res = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary',
    );

    expect(res.status).toBe(503);
  });

  it('rejects non-positive / non-integer PR numbers and invalid refresh values with 400', async () => {
    const app = mount();
    for (const bad of ['abc', '0', '-5', '1.5', '01']) {
      const res = await request(app).get(
        `/workspaces/primary/github/prs/${bad}/discussion-summary`,
      );
      expect(res.status).toBe(400);
      expect(res.body.errorKind).toBe('parse_error');
    }
    const badRefresh = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary?refresh=yes',
    );
    expect(badRefresh.status).toBe(400);
    expect(badRefresh.body.errorKind).toBe('parse_error');
    expect(fetchDiscussionMock).not.toHaveBeenCalled();
  });

  it('rejects unconfigured Enterprise hosts in repo before invoking gh, and allows configured hosts', async () => {
    fetchRemoteWebUrlMock.mockResolvedValue(
      'https://ghe.allowed.example/org/repo',
    );
    fetchDiscussionMock.mockResolvedValue({
      kind: 'ok',
      discussion: makeDiscussion(),
    });
    const app = mount();

    const blocked = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary?repo=evil.example%2Forg%2Frepo',
    );
    expect(blocked.status).toBe(400);
    expect(blocked.body.code).toBe('invalid_pr_reference');
    expect(fetchDiscussionMock).not.toHaveBeenCalled();

    const allowed = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary?repo=ghe.allowed.example%2Forg%2Frepo',
    );
    expect(allowed.status).toBe(200);
    expect(fetchDiscussionMock).toHaveBeenCalledTimes(1);
    expect(fetchDiscussionMock).toHaveBeenCalledWith(
      '/work/main',
      42,
      undefined,
      'ghe.allowed.example/org/repo',
    );
  });

  it('serves cached ok responses within TTL, isolates keys, and bypasses TTL on refresh=1', async () => {
    const firstDiscussion = makeDiscussion({ title: 'Initial title' });
    const refreshedDiscussion = makeDiscussion({ title: 'Refreshed title' });
    fetchDiscussionMock
      .mockResolvedValueOnce({ kind: 'ok', discussion: firstDiscussion })
      .mockResolvedValueOnce({ kind: 'ok', discussion: refreshedDiscussion });

    const app = mount(
      [
        makeRuntime('primary', '/work/main', true),
        makeRuntime('secondary', '/work/other', true),
      ],
      { discussionCacheTtlMs: 30_000 },
    );

    const r1 = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary',
    );
    const r2 = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary',
    );
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r2.body.discussion.title).toBe('Initial title');
    expect(fetchDiscussionMock).toHaveBeenCalledTimes(1);

    // refresh=1 bypasses TTL and refills the cache.
    const r3 = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary?refresh=1',
    );
    expect(r3.status).toBe(200);
    expect(r3.body.discussion.title).toBe('Refreshed title');
    expect(fetchDiscussionMock).toHaveBeenCalledTimes(2);

    // Subsequent normal read hits the newly refilled cache.
    const r4 = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary',
    );
    expect(r4.status).toBe(200);
    expect(r4.body.discussion.title).toBe('Refreshed title');
    expect(fetchDiscussionMock).toHaveBeenCalledTimes(2);

    // Secondary workspace does not share cache with primary.
    fetchDiscussionMock.mockResolvedValueOnce({
      kind: 'ok',
      discussion: makeDiscussion({ title: 'Secondary title' }),
    });
    const r5 = await request(app).get(
      '/workspaces/secondary/github/prs/42/discussion-summary',
    );
    expect(r5.status).toBe(200);
    expect(r5.body.discussion.title).toBe('Secondary title');
    expect(fetchDiscussionMock).toHaveBeenCalledTimes(3);
  });

  it('coalesces concurrent in-flight requests for the same key into a single gh fetch', async () => {
    let release!: (
      value: FetchGitHubPullRequestDiscussionSummaryResult,
    ) => void;
    fetchDiscussionMock.mockImplementationOnce(
      () =>
        new Promise<FetchGitHubPullRequestDiscussionSummaryResult>(
          (resolve) => {
            release = resolve;
          },
        ),
    );
    const app = mount();

    const p1 = request(app)
      .get('/workspaces/primary/github/prs/42/discussion-summary')
      .then((r) => r);
    const p2 = request(app)
      .get('/workspaces/primary/github/prs/42/discussion-summary')
      .then((r) => r);

    await new Promise((r) => setTimeout(r, 30));
    expect(fetchDiscussionMock).toHaveBeenCalledTimes(1);

    release({ kind: 'ok', discussion: makeDiscussion({ title: 'Shared' }) });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r1.body.discussion.title).toBe('Shared');
    expect(r2.body.discussion.title).toBe('Shared');
  });

  it('does not let an older slower request overwrite a newer refresh=1 cache entry', async () => {
    const resolvers: Array<
      (value: FetchGitHubPullRequestDiscussionSummaryResult) => void
    > = [];
    fetchDiscussionMock.mockImplementation(
      () =>
        new Promise<FetchGitHubPullRequestDiscussionSummaryResult>(
          (resolve) => {
            resolvers.push(resolve);
          },
        ),
    );
    const app = mount([makeRuntime('primary', '/work/main', true)], {
      discussionCacheTtlMs: 30_000,
    });

    const slow = request(app)
      .get('/workspaces/primary/github/prs/42/discussion-summary')
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 20));
    const fastRefresh = request(app)
      .get('/workspaces/primary/github/prs/42/discussion-summary?refresh=1')
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 20));
    expect(resolvers).toHaveLength(2);

    // Newer refresh settles first; older slow settles second.
    resolvers[1]!({
      kind: 'ok',
      discussion: makeDiscussion({ title: 'Fresh' }),
    });
    await fastRefresh;

    resolvers[0]!({
      kind: 'ok',
      discussion: makeDiscussion({ title: 'Stale' }),
    });
    await slow;

    const cached = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary',
    );
    expect(cached.status).toBe(200);
    expect(cached.body.discussion.title).toBe('Fresh');
    expect(fetchDiscussionMock).toHaveBeenCalledTimes(2);
  });

  it('never caches error / not_found / not_a_repo responses and redacts absolute paths in 502 errors', async () => {
    const raw =
      'spawn /Users/alice/.local/bin/gh EACCES in /work/main and /srv/git-root/sub via /opt/other/bin/gh';
    fetchDiscussionMock
      .mockResolvedValueOnce({
        kind: 'failed',
        message: raw,
        gitRoot: '/srv/git-root',
        binary: '/Users/alice/.local/bin/gh',
      })
      .mockResolvedValueOnce({ kind: 'not_found' })
      .mockResolvedValueOnce({ kind: 'cli_unavailable' })
      .mockResolvedValueOnce({ kind: 'not_a_repo' })
      .mockResolvedValueOnce({
        kind: 'ok',
        discussion: makeDiscussion({ title: 'Recovered' }),
      });

    const app = mount();

    const failedRes = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary',
    );
    expect(failedRes.status).toBe(502);
    expect(failedRes.body.code).toBe('github_pr_discussion_failed');
    expect(failedRes.body.error).not.toContain('/Users/alice');
    expect(failedRes.body.error).not.toContain('/work/main');
    expect(failedRes.body.error).not.toContain('/srv/git-root');
    expect(failedRes.body.error).not.toContain('/opt/other');
    expect(mockDebugLogger.debug).toHaveBeenCalledWith(
      'GitHub PR discussion failed',
      {
        workspaceCwd: '/work/main',
        gitRoot: '/srv/git-root',
        message: raw,
      },
    );

    const notFoundRes = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary',
    );
    expect(notFoundRes.status).toBe(404);
    expect(notFoundRes.body.code).toBe('github_pr_not_found');

    const cliUnavailableRes = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary',
    );
    expect(cliUnavailableRes.status).toBe(502);
    expect(cliUnavailableRes.body.code).toBe('github_cli_unavailable');

    const notARepoRes = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary',
    );
    expect(notARepoRes.status).toBe(200);
    expect(notARepoRes.body).toEqual({
      v: 1,
      workspaceCwd: '/work/main',
      available: false,
    });

    const okRes = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary',
    );
    expect(okRes.status).toBe(200);
    expect(okRes.body.discussion.title).toBe('Recovered');
    expect(fetchDiscussionMock).toHaveBeenCalledTimes(5);
  });

  it('maps core invalid_repo failure to 400 parse_error rather than 502', async () => {
    fetchDiscussionMock.mockResolvedValueOnce({
      kind: 'failed',
      message: 'invalid pull request repository',
      gitRoot: '/work/main',
      reason: 'invalid_repo',
    });
    const app = mount();

    const res = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary?repo=--bad',
    );
    expect(res.status).toBe(400);
    expect(res.body.errorKind).toBe('parse_error');
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('applies Cache-Control: no-store and X-Content-Type-Options: nosniff to early 400, 403, and 503 rejections', async () => {
    const guard = createWorkspaceGenerationGuard();
    guard.close();
    const app = mount([
      makeRuntime('primary', '/work/main', true),
      makeRuntime('untrusted', '/work/untrusted', false),
      makeRuntime('closing', '/work/closing', true, { generationGuard: guard }),
    ]);

    const badNum = await request(app).get(
      '/workspaces/primary/github/prs/0/discussion-summary',
    );
    expect(badNum.status).toBe(400);
    expect(badNum.headers['cache-control']).toContain('no-store');
    expect(badNum.headers['x-content-type-options']).toBe('nosniff');

    const untrusted = await request(app).get(
      '/workspaces/untrusted/github/prs/42/discussion-summary',
    );
    expect(untrusted.status).toBe(403);
    expect(untrusted.headers['cache-control']).toContain('no-store');
    expect(untrusted.headers['x-content-type-options']).toBe('nosniff');

    const closing = await request(app).get(
      '/workspaces/closing/github/prs/42/discussion-summary',
    );
    expect(closing.status).toBe(503);
    expect(closing.headers['cache-control']).toContain('no-store');
    expect(closing.headers['x-content-type-options']).toBe('nosniff');
  });

  it('evicts the previous cached ok snapshot when a newer refresh=1 fails so subsequent plain GETs refetch', async () => {
    fetchDiscussionMock
      .mockResolvedValueOnce({
        kind: 'ok',
        discussion: makeDiscussion({ title: 'Old' }),
      })
      .mockResolvedValueOnce({
        kind: 'failed',
        message: 'gh: API rate limit exceeded',
        gitRoot: '/work/main',
      })
      .mockResolvedValueOnce({
        kind: 'ok',
        discussion: makeDiscussion({ title: 'Fresh' }),
      });

    const app = mount([makeRuntime('primary', '/work/main', true)], {
      discussionCacheTtlMs: 30_000,
    });

    const r1 = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary',
    );
    expect(r1.status).toBe(200);
    expect(r1.body.discussion.title).toBe('Old');

    const r2 = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary?refresh=1',
    );
    expect(r2.status).toBe(502);
    // Without binary='gh', the literal word "gh" stays intact in the error text.
    expect(r2.body.error).toContain('gh: API rate limit exceeded');

    const r3 = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary',
    );
    expect(r3.status).toBe(200);
    expect(r3.body.discussion.title).toBe('Fresh');
    expect(fetchDiscussionMock).toHaveBeenCalledTimes(3);
  });

  it('evicts the oldest cached discussion once the 100-entry capacity bound is exceeded', async () => {
    fetchDiscussionMock.mockImplementation(
      async (_cwd: string, prNumber: number) => ({
        kind: 'ok',
        discussion: makeDiscussion({
          number: prNumber,
          title: `PR #${prNumber}`,
        }),
      }),
    );

    const app = mount([makeRuntime('primary', '/work/main', true)], {
      discussionCacheTtlMs: 60_000,
    });

    for (let n = 1; n <= 101; n += 1) {
      const res = await request(app).get(
        `/workspaces/primary/github/prs/${n}/discussion-summary`,
      );
      expect(res.status).toBe(200);
      expect(res.body.discussion.number).toBe(n);
    }
    expect(fetchDiscussionMock).toHaveBeenCalledTimes(101);

    // Entries 2 and 101 are inside the retained 100-entry window -> cache hits.
    const hitOldestSurviving = await request(app).get(
      '/workspaces/primary/github/prs/2/discussion-summary',
    );
    expect(hitOldestSurviving.status).toBe(200);
    const hitNewest = await request(app).get(
      '/workspaces/primary/github/prs/101/discussion-summary',
    );
    expect(hitNewest.status).toBe(200);
    expect(fetchDiscussionMock).toHaveBeenCalledTimes(101);

    // Entry 1 was evicted by entry 101 -> must re-spawn fetch.
    const missEvicted = await request(app).get(
      '/workspaces/primary/github/prs/1/discussion-summary',
    );
    expect(missEvicted.status).toBe(200);
    expect(fetchDiscussionMock).toHaveBeenCalledTimes(102);
  });

  it('prevents a slower earlier request from repopulating the cache after a newer refresh fails', async () => {
    let resolveSlow!: (
      v: FetchGitHubPullRequestDiscussionSummaryResult,
    ) => void;
    let markSlowStarted!: () => void;
    const slowStarted = new Promise<void>((resolve) => {
      markSlowStarted = resolve;
    });
    const slowPromise =
      new Promise<FetchGitHubPullRequestDiscussionSummaryResult>((resolve) => {
        resolveSlow = resolve;
      });
    fetchDiscussionMock
      .mockImplementationOnce(() => {
        markSlowStarted();
        return slowPromise;
      })
      .mockResolvedValueOnce({
        kind: 'failed',
        message: 'upstream temporary error',
        gitRoot: '/work/main',
      })
      .mockResolvedValueOnce({
        kind: 'ok',
        discussion: makeDiscussion({ number: 42, title: 'Fresh title' }),
      });

    const app = mount([makeRuntime('primary', '/work/main', true)], {
      discussionCacheTtlMs: 60_000,
    });

    const slowReq = request(app)
      .get('/workspaces/primary/github/prs/42/discussion-summary')
      .then((res) => res);
    await slowStarted;
    const failedRefresh = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary?refresh=1',
    );
    expect(failedRefresh.status).toBe(502);

    resolveSlow({
      kind: 'ok',
      discussion: makeDiscussion({ number: 42, title: 'Stale title' }),
    });
    const slowRes = await slowReq;
    expect(slowRes.status).toBe(200);

    // Subsequent normal fetch must NOT receive the stale snapshot from slowReq.
    const nextRes = await request(app).get(
      '/workspaces/primary/github/prs/42/discussion-summary',
    );
    expect(nextRes.status).toBe(200);
    expect(nextRes.body.discussion.title).toBe('Fresh title');
    expect(fetchDiscussionMock).toHaveBeenCalledTimes(3);
  });
});
