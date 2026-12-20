/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchGitHubPullRequests,
  type GitHubPullRequest,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import {
  defaultPrWatchDir,
  defaultPrWatchUiDir,
  writePrWatchState,
} from '../server/pr-watch-store.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import { registerWorkspaceGitHubPrRoutesBundle } from './workspace-github-pr-bundle.js';
import {
  enrichPullRequestsWithPrWatchState,
  resolvePrWatchLookupDirs,
} from './workspace-github-prs-enrichment.js';
import { registerWorkspaceQualifiedGitHubPrsRoutes } from './workspace-github-prs.js';

vi.mock('@qwen-code/qwen-code-core/utils/github-prs.js', async () => {
  const actual = await vi.importActual<
    typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
  >('@qwen-code/qwen-code-core/utils/github-prs.js');
  return {
    ...actual,
    fetchGitHubPullRequests: vi.fn(),
  };
});

const fetchGitHubPullRequestsMock = vi.mocked(fetchGitHubPullRequests);
const HEAD_A = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const HEAD_B = 'b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3';
const tempDirs: string[] = [];

afterEach(() => {
  vi.clearAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePr(overrides: Partial<GitHubPullRequest> = {}): GitHubPullRequest {
  return {
    number: 503,
    title: 'Unbound PR',
    url: 'https://github.com/o/r/pull/503',
    author: 'alice',
    headRefName: 'feat/unbound',
    baseRefName: 'main',
    headSha: HEAD_A,
    mergeable: 'mergeable',
    state: 'open',
    reviewDecision: 'approved',
    checks: 'passing',
    updatedAt: 1_700_000_000,
    ...overrides,
  };
}

describe('workspace-github-prs PR watch state enrichment', () => {
  it('enriches unbound open PRs with current-head verification, unresolvedReviewThreads, and fallback mergeable while rejecting stale-head state', async () => {
    const watchDir = makeTempDir('pr-watch-enrich-');
    await writePrWatchState(
      watchDir,
      { host: 'github.com', repo: 'o/r', number: 503 },
      {
        pr: { host: 'github.com', repo: 'o/r', number: 503 },
        observedAt: '2026-12-19T10:00:00.000Z',
        commentsObservedAt: '2026-12-19T10:00:00.000Z',
        headSha: HEAD_A,
        mergeable: 'conflicting',
        unresolvedReviewThreads: 2,
        verification: {
          status: 'failed',
          reason: 'findings',
          headSha: HEAD_A.slice(0, 7).toUpperCase(),
          updatedAt: '2026-12-19T10:00:00.000Z',
        },
      },
    );
    await writePrWatchState(
      watchDir,
      { host: 'github.com', repo: 'o/r', number: 504 },
      {
        pr: { host: 'github.com', repo: 'o/r', number: 504 },
        observedAt: '2026-12-19T10:00:00.000Z',
        commentsObservedAt: '2026-12-19T10:00:00.000Z',
        headSha: HEAD_A,
        unresolvedReviewThreads: 4,
        verification: {
          status: 'failed',
          reason: 'findings',
          headSha: HEAD_A,
          updatedAt: '2026-12-19T10:00:00.000Z',
        },
      },
    );

    const enriched = await enrichPullRequestsWithPrWatchState(
      [
        makePr({
          number: 503,
          url: 'https://github.com/o/r/pull/503',
          mergeable: 'unknown',
        }),
        // Moved to HEAD_B -> stale watch state pointing at HEAD_A must not leak.
        makePr({
          number: 504,
          url: 'https://github.com/o/r/pull/504',
          headSha: HEAD_B,
        }),
        // Merged PR -> skipped.
        makePr({
          number: 505,
          url: 'https://github.com/o/r/pull/503',
          state: 'merged',
        }),
      ],
      [watchDir],
    );

    expect(enriched[0]).toMatchObject({
      number: 503,
      mergeable: 'conflicting',
      unresolvedReviewThreads: 2,
      verification: expect.objectContaining({ status: 'failed' }),
    });
    expect(enriched[1]?.verification).toBeUndefined();
    expect(enriched[1]?.unresolvedReviewThreads).toBeUndefined();
    expect(enriched[2]?.verification).toBeUndefined();
  });

  it('joins watch-store verification and unresolved threads in GET /workspaces/:workspace/github/prs for unbound PRs', async () => {
    const watchDir = makeTempDir('pr-watch-route-');
    await writePrWatchState(
      watchDir,
      { host: 'github.com', repo: 'o/r', number: 503 },
      {
        pr: { host: 'github.com', repo: 'o/r', number: 503 },
        observedAt: '2026-12-19T10:05:00.000Z',
        commentsObservedAt: '2026-12-19T10:05:00.000Z',
        headSha: HEAD_A,
        unresolvedReviewThreads: 1,
        verification: {
          status: 'failed',
          reason: 'blocked',
          headSha: HEAD_A.slice(0, 7),
          updatedAt: '2026-12-19T10:05:00.000Z',
        },
      },
    );

    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [makePr()],
    });

    const app = express();
    const runtime = {
      workspaceId: 'primary',
      workspaceCwd: '/repo',
      primary: true,
      trusted: true,
      env: {
        mode: 'parent-process' as const,
        overlayKeys: [],
        effectiveEnv: {},
      },
      bridge: { publishWorkspaceEvent: () => {} },
    };
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([runtime as never]),
      sendBridgeError: (_res, err) => {
        throw err;
      },
      mutate: () => (_req, _res, next) => next(),
      prWatchDir: watchDir,
    });

    const res = await request(app).get('/workspaces/primary/github/prs');
    expect(res.status).toBe(200);
    expect(res.body.pullRequests[0]).toMatchObject({
      number: 503,
      unresolvedReviewThreads: 1,
      verification: expect.objectContaining({
        status: 'failed',
        reason: 'blocked',
      }),
    });
  });

  it('includes managed-local scoped pr-watch-ui dir in lookup dirs and enriches through the route bundle', async () => {
    const dataDir = makeTempDir('pr-watch-managed-data-');
    const repoCwd = makeTempDir('pr-watch-managed-repo-');
    const uiWatchDirOptions = {
      baseDir: dataDir,
      scopeKey: 'managed-local',
    };
    const scopedDir = defaultPrWatchUiDir(repoCwd, uiWatchDirOptions);
    expect(
      resolvePrWatchLookupDirs({
        primaryWorkspaceCwd: repoCwd,
        uiWatchDirOptions,
      }),
    ).toEqual(expect.arrayContaining([defaultPrWatchDir(), scopedDir]));
    expect(
      resolvePrWatchLookupDirs({ primaryWorkspaceCwd: repoCwd }),
    ).toContain(defaultPrWatchUiDir(repoCwd));

    await writePrWatchState(
      scopedDir,
      { host: 'github.com', repo: 'managed/local-test', number: 503 },
      {
        pr: { host: 'github.com', repo: 'managed/local-test', number: 503 },
        observedAt: '2026-12-19T10:06:00.000Z',
        commentsObservedAt: '2026-12-19T10:06:00.000Z',
        headSha: HEAD_A,
        unresolvedReviewThreads: 2,
        verification: {
          status: 'failed',
          reason: 'findings',
          headSha: HEAD_A.slice(0, 7),
          updatedAt: '2026-12-19T10:06:00.000Z',
        },
      },
    );

    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        makePr({
          url: 'https://github.com/managed/local-test/pull/503',
        }),
      ],
    });

    const app = express();
    const runtime = {
      workspaceId: 'primary',
      workspaceCwd: repoCwd,
      primary: true,
      trusted: true,
      env: {
        mode: 'parent-process' as const,
        overlayKeys: [],
        effectiveEnv: {},
      },
      bridge: { publishWorkspaceEvent: () => {} },
    };
    registerWorkspaceGitHubPrRoutesBundle(app, {
      workspaceRegistry: createWorkspaceRegistry([runtime as never]),
      sendBridgeError: (_res, err) => {
        throw err;
      },
      mutate: () => (_req, _res, next) => next(),
      prWatchUiDirOptions: uiWatchDirOptions,
    });

    const res = await request(app).get('/workspaces/primary/github/prs');
    expect(res.status).toBe(200);
    expect(res.body.pullRequests[0]).toMatchObject({
      number: 503,
      unresolvedReviewThreads: 2,
      verification: expect.objectContaining({
        status: 'failed',
        reason: 'findings',
      }),
    });
  });
});
