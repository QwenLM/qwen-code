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
  type PrWatchIdentity,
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
const prId = (repo: string, number: number): PrWatchIdentity => ({
  host: 'github.com',
  repo,
  number,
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
type WatchState = Parameters<typeof writePrWatchState>[2];
function makeState(
  pr: PrWatchIdentity,
  overrides: Partial<WatchState> = {},
): WatchState {
  const observedAt = overrides.observedAt ?? '2026-12-19T10:00:00.000Z';
  return {
    pr,
    observedAt,
    commentsObservedAt: observedAt,
    headSha: HEAD_A,
    ...overrides,
  };
}
const writeState = (
  dir: string,
  pr: PrWatchIdentity,
  overrides: Partial<WatchState> = {},
) => writePrWatchState(dir, pr, makeState(pr, overrides));
const failedVerification = (
  updatedAt: string,
  reason: 'findings' | 'blocked',
  headSha = HEAD_A.slice(0, 7),
) => ({ status: 'failed' as const, reason, headSha, updatedAt });
function makeRuntime(workspaceCwd: string) {
  return {
    workspaceId: 'primary',
    workspaceCwd,
    primary: true,
    trusted: true,
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
    bridge: { publishWorkspaceEvent: () => {} },
  };
}
const routeBridge = {
  sendBridgeError: (_res: unknown, err: unknown) => {
    throw err;
  },
  mutate: () => (_req: unknown, _res: unknown, next: () => void) => next(),
};
async function requestPrs(
  register: (app: express.Express, deps: never) => unknown,
  deps: Record<string, unknown>,
) {
  const app = express();
  register(app, deps as never);
  return request(app).get('/workspaces/primary/github/prs');
}
describe('workspace-github-prs PR watch state enrichment', () => {
  it('enriches unbound open PRs with current-head verification, unresolvedReviewThreads, and fallback mergeable while rejecting stale-head state', async () => {
    const watchDir = makeTempDir('pr-watch-enrich-');
    const id503 = prId('o/r', 503);
    const id504 = prId('o/r', 504);
    const id506 = prId('o/r', 506);
    const id507 = prId('o/r', 507);
    await writeState(watchDir, id503, {
      mergeable: 'conflicting',
      unresolvedReviewThreads: 2,
      verification: failedVerification(
        '2026-12-19T10:00:00.000Z',
        'findings',
        HEAD_A.slice(0, 7).toUpperCase(),
      ),
    });
    await writeState(watchDir, id504, {
      unresolvedReviewThreads: 4,
      verification: failedVerification('2026-12-19T10:00:00.000Z', 'findings'),
    });
    await writeState(watchDir, id506);
    await writeState(watchDir, id507, {
      unresolvedReviewThreadsTruncated: true,
    });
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
        // Fresh comment sample after all threads resolved -> explicit zero.
        makePr({ number: 506, url: 'https://github.com/o/r/pull/506' }),
        // Older pages remain outside the sampled window -> unknown count, not zero.
        makePr({ number: 507, url: 'https://github.com/o/r/pull/507' }),
      ],
      [watchDir],
    );
    expect(enriched[0]).toMatchObject({
      number: 503,
      mergeable: 'conflicting',
      unresolvedReviewThreads: 2,
      verification: { status: 'failed' },
    });
    expect(enriched[1]?.verification).toBeUndefined();
    expect(enriched[1]?.unresolvedReviewThreads).toBeUndefined();
    expect(enriched[2]?.verification).toBeUndefined();
    expect(enriched[3]?.unresolvedReviewThreads).toBe(0);
    expect(enriched[4]?.unresolvedReviewThreads).toBeUndefined();
    expect(enriched[4]?.unresolvedReviewThreadsTruncated).toBe(true);
  });
  it('joins watch-store verification and unresolved threads in GET /workspaces/:workspace/github/prs for unbound PRs', async () => {
    const watchDir = makeTempDir('pr-watch-route-');
    const id = prId('o/r', 503);
    const at = '2026-12-19T10:05:00.000Z';
    await writeState(watchDir, id, {
      observedAt: at,
      unresolvedReviewThreads: 1,
      verification: failedVerification(at, 'blocked'),
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [makePr()],
    });
    const res = await requestPrs(registerWorkspaceQualifiedGitHubPrsRoutes, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('/repo') as never,
      ]),
      ...routeBridge,
      prWatchDir: watchDir,
    });
    expect(res.status).toBe(200);
    expect(res.body.pullRequests[0]).toMatchObject({
      number: 503,
      unresolvedReviewThreads: 1,
      verification: { status: 'failed', reason: 'blocked' },
    });
  });
  it('includes managed-local scoped pr-watch-ui dir in lookup dirs and enriches through the route bundle', async () => {
    const dataDir = makeTempDir('pr-watch-managed-data-');
    const repoCwd = makeTempDir('pr-watch-managed-repo-');
    const uiWatchDirOptions = { baseDir: dataDir, scopeKey: 'managed-local' };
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
    const id = prId('managed/local-test', 503);
    const at = '2026-12-19T10:06:00.000Z';
    await writeState(scopedDir, id, {
      observedAt: at,
      unresolvedReviewThreads: 2,
      verification: failedVerification(at, 'findings'),
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        makePr({
          url: 'https://github.com/managed/local-test/pull/503',
        }),
      ],
    });
    const res = await requestPrs(registerWorkspaceGitHubPrRoutesBundle, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime(repoCwd) as never,
      ]),
      ...routeBridge,
      prWatchUiDirOptions: uiWatchDirOptions,
    });
    expect(res.status).toBe(200);
    expect(res.body.pullRequests[0]).toMatchObject({
      number: 503,
      unresolvedReviewThreads: 2,
      verification: { status: 'failed', reason: 'findings' },
    });
  });
});
