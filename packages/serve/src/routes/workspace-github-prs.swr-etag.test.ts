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
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fetchGitHubPullRequestFiles,
  fetchGitHubPullRequests,
  type FetchGitHubPullRequestFilesResult,
  type FetchGitHubPullRequestsResult,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  WorkspaceGenerationClosedError,
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceGenerationGuard,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  registerWorkspaceQualifiedGitHubPrsRoutes,
  resolveWorkspacePrRepositoryScope,
} from './workspace-github-prs.js';
import { registerWorkspaceGitHubPrViewedRoutes } from './workspace-github-pr-viewed.js';
vi.mock(
  '@qwen-code/qwen-code-core/utils/github-prs.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
    >()),
    fetchGitHubPullRequestFiles: vi.fn(),
    fetchGitHubPullRequests: vi.fn(),
  }),
);
const fetchPrsMock = vi.mocked(fetchGitHubPullRequests);
const fetchFilesMock = vi.mocked(fetchGitHubPullRequestFiles);
const passthroughMutate = () =>
  ((_req: unknown, _res: unknown, next: () => void) => next()) as never;
const PR_V1 = {
  number: 42,
  title: 'PR v1',
  url: 'https://github.com/o/r/pull/42',
  author: 'octocat',
  headRefName: 'feat/v1',
  state: 'open' as const,
  reviewDecision: 'approved' as const,
  checks: 'passing' as const,
  updatedAt: 1_800_000_000,
};
const PR_V2 = { ...PR_V1, title: 'PR v2', updatedAt: 1_800_000_100 };
const makeFilesResult = (
  headSha: string,
): Extract<FetchGitHubPullRequestFilesResult, { kind: 'ok' }> => ({
  kind: 'ok',
  files: {
    files: [{ path: `${headSha}.ts`, additions: 1, deletions: 0 }],
    hiddenCount: 0,
    additions: 1,
    deletions: 0,
    headSha: headSha.repeat(40),
  },
});
const unavailableViewedFiles = vi.fn().mockResolvedValue({
  kind: 'error' as const,
  reason: 'failed' as const,
  message: 'unavailable',
});
function makeRuntime(
  workspaceId: string,
  workspaceCwd: string,
  options: {
    generationGuard?: ReturnType<typeof createWorkspaceGenerationGuard>;
    effectiveEnv?: Record<string, string | undefined>;
    trusted?: boolean;
  } = {},
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: workspaceId === 'primary',
    trusted: options.trusted ?? true,
    generationGuard: options.generationGuard,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      ...(options.effectiveEnv !== undefined
        ? { effectiveEnv: options.effectiveEnv }
        : {}),
    },
    bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}
type PrsRouteDeps = Parameters<
  typeof registerWorkspaceQualifiedGitHubPrsRoutes
>[1];
function mount(
  target: string | WorkspaceRegistry,
  overrides: Partial<Omit<PrsRouteDeps, 'workspaceRegistry'>> = {},
) {
  const app = express();
  const workspaceRegistry =
    typeof target === 'string'
      ? createWorkspaceRegistry([makeRuntime('primary', target)])
      : target;
  const routes = registerWorkspaceQualifiedGitHubPrsRoutes(app, {
    sendBridgeError,
    mutate: passthroughMutate,
    ...overrides,
    workspaceRegistry,
  });
  return { app, workspaceRegistry, ...routes };
}
function closedOnCall(n: number): WorkspaceGenerationGuard {
  let calls = 0;
  return {
    id: 'closed-on-call',
    closed: false,
    close() {},
    assertOpen() {
      if (++calls === n) throw new WorkspaceGenerationClosedError();
    },
  };
}
const writeGitConfig = (dir: string, body: string): void => {
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'config'), body);
};
async function withTempDir<T>(
  prefix: string,
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
describe('workspace GitHub PR list and files SWR + ETag/304', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchPrsMock.mockReset();
    fetchFilesMock.mockReset();
  });
  it('emits weak ETag on /github/prs, answers 304 on If-None-Match, serves SWR immediately with single-flight background refresh, and honors refresh=1', async () => {
    let clock = 10_000;
    let resolveBg!: (r: FetchGitHubPullRequestsResult) => void;
    fetchPrsMock
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR_V1] })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveBg = resolve;
          }),
      )
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR_V2] });
    const { app } = mount('/work/swr-prs', {
      cacheTtlMs: 30_000,
      staleTtlMs: 300_000,
      now: () => clock,
    });
    const first = await request(app).get('/workspaces/primary/github/prs');
    expect(first.status).toBe(200);
    expect(first.headers['etag']).toMatch(/^W\/"pr-[0-9a-f]{24}"$/);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body.pullRequests).toEqual([PR_V1]);
    expect(fetchPrsMock).toHaveBeenCalledTimes(1);
    const notMod = await request(app)
      .get('/workspaces/primary/github/prs')
      .set('If-None-Match', first.headers['etag']!);
    expect(notMod.status).toBe(304);
    expect(notMod.headers['etag']).toBe(first.headers['etag']);
    expect(notMod.text).toBe('');
    expect(fetchPrsMock).toHaveBeenCalledTimes(1);
    // Advance into the stale SWR window and coalesce one background refresh.
    clock = 45_000;
    const staleA = await request(app).get('/workspaces/primary/github/prs');
    const staleB = await request(app)
      .get('/workspaces/primary/github/prs')
      .set('If-None-Match', first.headers['etag']!);
    expect(staleA.status).toBe(200);
    expect(staleA.body.pullRequests).toEqual([PR_V1]);
    expect(staleA.body.fetchedAt).toBe(10_000);
    expect(staleB.status).toBe(304);
    expect(fetchPrsMock).toHaveBeenCalledTimes(2);
    clock = 46_000;
    resolveBg({ kind: 'ok', pullRequests: [PR_V2] });
    await new Promise((r) => setTimeout(r, 10));
    const updated = await request(app)
      .get('/workspaces/primary/github/prs')
      .set('If-None-Match', first.headers['etag']!);
    expect(updated.status).toBe(200);
    expect(updated.body.pullRequests).toEqual([PR_V2]);
    expect(updated.body.fetchedAt).toBe(46_000);
    expect(updated.headers['etag']).not.toBe(first.headers['etag']);
    expect(fetchPrsMock).toHaveBeenCalledTimes(2);
    // ?refresh=1 forces a synchronous reload even while fresh.
    clock = 47_000;
    const forced = await request(app).get(
      '/workspaces/primary/github/prs?refresh=1',
    );
    expect(forced.status).toBe(200);
    expect(forced.body.fetchedAt).toBe(47_000);
    expect(fetchPrsMock).toHaveBeenCalledTimes(3);
  });
  it('aborts background SWR refresh on invalidate and blocks commit when generationGuard closes', async () => {
    let clock = 1_000;
    const bgSignals: AbortSignal[] = [];
    let resolveBg1!: (r: FetchGitHubPullRequestsResult) => void;
    let resolveBg2!: (r: FetchGitHubPullRequestsResult) => void;
    fetchPrsMock
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR_V1] })
      .mockImplementationOnce((_cwd, _env, opts) => {
        if (opts?.signal) bgSignals.push(opts.signal);
        return new Promise((resolve) => {
          resolveBg1 = resolve;
        });
      })
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR_V1] })
      .mockImplementationOnce((_cwd, _env, opts) => {
        if (opts?.signal) bgSignals.push(opts.signal);
        return new Promise((resolve) => {
          resolveBg2 = resolve;
        });
      });
    const guard = createWorkspaceGenerationGuard();
    const { app, invalidatePrsCache } = mount(
      createWorkspaceRegistry([
        makeRuntime('primary', '/work/swr-guard', { generationGuard: guard }),
      ]),
      { cacheTtlMs: 10_000, staleTtlMs: 60_000, now: () => clock },
    );
    await request(app).get('/workspaces/primary/github/prs');
    clock = 15_000;
    await request(app).get('/workspaces/primary/github/prs');
    expect(bgSignals).toHaveLength(1);
    expect(bgSignals[0]!.aborted).toBe(false);
    invalidatePrsCache('/work/swr-guard');
    expect(bgSignals[0]!.aborted).toBe(true);
    resolveBg1({ kind: 'ok', pullRequests: [PR_V2] });
    await new Promise((r) => setTimeout(r, 10));
    clock = 16_000;
    const afterInvalidate = await request(app).get(
      '/workspaces/primary/github/prs',
    );
    expect(afterInvalidate.status).toBe(200);
    expect(afterInvalidate.body.pullRequests).toEqual([PR_V1]);
    expect(fetchPrsMock).toHaveBeenCalledTimes(3);
    // Close generationGuard mid-refresh; stale generation output must not commit.
    clock = 30_000;
    await request(app).get('/workspaces/primary/github/prs');
    expect(bgSignals).toHaveLength(2);
    guard.close();
    resolveBg2({ kind: 'ok', pullRequests: [PR_V2] });
    await new Promise((r) => setTimeout(r, 10));
    const closedRes = await request(app).get('/workspaces/primary/github/prs');
    expect(closedRes.status).toBe(503);
  });
  it('caches /files with SWR + weak ETag 304, honors ?refresh=1, and invalidates per PR', async () => {
    let clock = 5_000;
    let resolveBg!: (r: FetchGitHubPullRequestFilesResult) => void;
    const filesV1: FetchGitHubPullRequestFilesResult = {
      kind: 'ok',
      files: {
        files: [{ path: 'a.ts', additions: 2, deletions: 1 }],
        hiddenCount: 0,
        additions: 2,
        deletions: 1,
        headSha: '1'.repeat(40),
      },
    };
    const filesV2: FetchGitHubPullRequestFilesResult = {
      kind: 'ok',
      files: {
        files: [{ path: 'b.ts', additions: 5, deletions: 0 }],
        hiddenCount: 0,
        additions: 5,
        deletions: 0,
        headSha: '2'.repeat(40),
      },
    };
    fetchFilesMock
      .mockResolvedValueOnce(filesV1)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveBg = resolve;
          }),
      )
      .mockResolvedValueOnce(filesV2);
    const { app, invalidatePrsCache } = mount('/work/swr-files', {
      fetchViewedFiles: unavailableViewedFiles,
      now: () => clock,
    });
    const first = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );
    expect(first.status).toBe(200);
    expect(first.headers['etag']).toMatch(/^W\/"pr-[0-9a-f]{24}"$/);
    expect(first.body.headSha).toBe('1'.repeat(40));
    const notMod = await request(app)
      .get('/workspaces/primary/github/prs/42/files')
      .set('If-None-Match', first.headers['etag']!);
    expect(notMod.status).toBe(304);
    expect(fetchFilesMock).toHaveBeenCalledTimes(1);
    clock = 40_000;
    const stale = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );
    expect(stale.status).toBe(200);
    expect(stale.body.headSha).toBe('1'.repeat(40));
    expect(fetchFilesMock).toHaveBeenCalledTimes(2);
    resolveBg(filesV2);
    await new Promise((r) => setTimeout(r, 10));
    const afterBg = await request(app)
      .get('/workspaces/primary/github/prs/42/files')
      .set('If-None-Match', first.headers['etag']!);
    expect(afterBg.status).toBe(200);
    expect(afterBg.body.headSha).toBe('2'.repeat(40));
    expect(afterBg.headers['etag']).not.toBe(first.headers['etag']);
    invalidatePrsCache('/work/swr-files', 42);
    const reloaded = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );
    expect(reloaded.status).toBe(200);
    expect(fetchFilesMock).toHaveBeenCalledTimes(3);
  });
  it('isolates /github/prs cache across distinct effectiveEnv tokens within the same git root', async () => {
    await withTempDir('ws-gh-prs-env-', async (repoRoot) => {
      fs.mkdirSync(path.join(repoRoot, '.git'));
      const subA = path.join(repoRoot, 'a');
      const subB = path.join(repoRoot, 'b');
      fs.mkdirSync(subA, { recursive: true });
      fs.mkdirSync(subB, { recursive: true });
      fetchPrsMock
        .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR_V1] })
        .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR_V2] });
      const { app } = mount(
        createWorkspaceRegistry([
          makeRuntime('primary', subA, {
            effectiveEnv: { GH_TOKEN: 'token-a' },
          }),
          makeRuntime('ws-b', subB, {
            effectiveEnv: { GH_TOKEN: 'token-b' },
          }),
        ]),
      );
      const resA = await request(app).get('/workspaces/primary/github/prs');
      const resB = await request(app).get('/workspaces/ws-b/github/prs');
      expect(resA.body.pullRequests).toEqual([PR_V1]);
      expect(resB.body.pullRequests).toEqual([PR_V2]);
      expect(fetchPrsMock).toHaveBeenCalledTimes(2);
    });
  });
  it('answers 304 on matching If-None-Match even when the request sends Cache-Control: no-cache', async () => {
    fetchPrsMock.mockResolvedValueOnce({
      kind: 'ok',
      pullRequests: [PR_V1],
    });
    const { app } = mount('/work/etag-no-cache');
    const first = await request(app).get('/workspaces/primary/github/prs');
    expect(first.status).toBe(200);
    const second = await request(app)
      .get('/workspaces/primary/github/prs')
      .set('If-None-Match', first.headers['etag']!)
      .set('Cache-Control', 'no-cache');
    expect(second.status).toBe(304);
    expect(second.headers['etag']).toBe(first.headers['etag']);
    expect(fetchPrsMock).toHaveBeenCalledTimes(1);
  });
  it('does not reuse a previous runtime generation cache after replacement', async () => {
    const clock = 10_000;
    fetchPrsMock
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR_V1] })
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR_V2] });
    const registry = createWorkspaceRegistry([
      makeRuntime('primary', '/work/replaced-runtime'),
    ]);
    const { app } = mount(registry, {
      cacheTtlMs: 30_000,
      staleTtlMs: 300_000,
      now: () => clock,
    });
    const first = await request(app).get('/workspaces/primary/github/prs');
    expect(first.status).toBe(200);
    expect(first.body.pullRequests).toEqual([PR_V1]);
    expect(fetchPrsMock).toHaveBeenCalledTimes(1);
    const entry = registry.getEntryByWorkspaceId('primary')!;
    expect(registry.beginReplacement(entry, 'rev-2')).toBe(true);
    registry.activateReplacement(
      entry,
      makeRuntime('primary', '/work/replaced-runtime'),
      'rev-2',
    );
    // A new runtime generation must not reuse the old snapshot or in-flight.
    const second = await request(app).get('/workspaces/primary/github/prs');
    expect(second.status).toBe(200);
    expect(second.body.pullRequests).toEqual([PR_V2]);
    expect(fetchPrsMock).toHaveBeenCalledTimes(2);
  });
  const replacePrimaryRuntime = (
    registry: ReturnType<typeof createWorkspaceRegistry>,
    workspaceCwd: string,
    revision: string,
  ): void => {
    const entry = registry.getEntryByWorkspaceId('primary')!;
    expect(registry.beginReplacement(entry, revision)).toBe(true);
    registry.activateReplacement(
      entry,
      makeRuntime('primary', workspaceCwd),
      revision,
    );
  };
  it('does not join an in-flight /github/prs load from a replaced runtime generation', async () => {
    let resolveOld!: (r: FetchGitHubPullRequestsResult) => void;
    fetchPrsMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR_V2] });
    const registry = createWorkspaceRegistry([
      makeRuntime('primary', '/work/inflight-list-runtime'),
    ]);
    const { app } = mount(registry);
    const oldPromise = request(app)
      .get('/workspaces/primary/github/prs')
      .then((res) => res)
      .catch(() => undefined);
    await vi.waitFor(() => expect(fetchPrsMock).toHaveBeenCalledTimes(1));
    replacePrimaryRuntime(
      registry,
      '/work/inflight-list-runtime',
      'rev-inflight-list',
    );
    const freshPromise = request(app)
      .get('/workspaces/primary/github/prs')
      .then((res) => res);
    const releaseOld = () => resolveOld({ kind: 'ok', pullRequests: [PR_V1] });
    try {
      await vi.waitFor(() => expect(fetchPrsMock).toHaveBeenCalledTimes(2), {
        timeout: 2000,
      });
      releaseOld();
      const fresh = await freshPromise;
      expect(fresh.status).toBe(200);
      expect(fresh.body.pullRequests).toEqual([PR_V2]);
      expect(fetchPrsMock).toHaveBeenCalledTimes(2);
    } finally {
      releaseOld();
      await Promise.allSettled([oldPromise, freshPromise]);
    }
  });
  it('does not serve cached /files from a replaced runtime generation', async () => {
    const clock = 10_000;
    fetchFilesMock
      .mockResolvedValueOnce(makeFilesResult('1'))
      .mockResolvedValueOnce(makeFilesResult('2'));
    const registry = createWorkspaceRegistry([
      makeRuntime('primary', '/work/cached-files-runtime'),
    ]);
    const { app } = mount(registry, {
      fetchViewedFiles: unavailableViewedFiles,
      now: () => clock,
    });
    const first = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );
    expect(first.status).toBe(200);
    expect(first.body.headSha).toBe('1'.repeat(40));
    expect(fetchFilesMock).toHaveBeenCalledTimes(1);
    replacePrimaryRuntime(
      registry,
      '/work/cached-files-runtime',
      'rev-cached-files',
    );
    const second = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );
    expect(second.status).toBe(200);
    expect(second.body.headSha).toBe('2'.repeat(40));
    expect(fetchFilesMock).toHaveBeenCalledTimes(2);
  });
  it('does not join an in-flight /files load from a replaced runtime generation', async () => {
    let resolveOld!: (r: FetchGitHubPullRequestFilesResult) => void;
    fetchFilesMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve;
          }),
      )
      .mockResolvedValueOnce(makeFilesResult('2'));
    const registry = createWorkspaceRegistry([
      makeRuntime('primary', '/work/inflight-files-runtime'),
    ]);
    const { app } = mount(registry, {
      fetchViewedFiles: unavailableViewedFiles,
    });
    const oldPromise = request(app)
      .get('/workspaces/primary/github/prs/42/files')
      .then((res) => res)
      .catch(() => undefined);
    await vi.waitFor(() => expect(fetchFilesMock).toHaveBeenCalledTimes(1));
    replacePrimaryRuntime(
      registry,
      '/work/inflight-files-runtime',
      'rev-inflight-files',
    );
    const freshPromise = request(app)
      .get('/workspaces/primary/github/prs/42/files')
      .then((res) => res);
    const releaseOld = () => resolveOld(makeFilesResult('1'));
    try {
      await vi.waitFor(() => expect(fetchFilesMock).toHaveBeenCalledTimes(2), {
        timeout: 2000,
      });
      releaseOld();
      const fresh = await freshPromise;
      expect(fresh.status).toBe(200);
      expect(fresh.body.headSha).toBe('2'.repeat(40));
      expect(fetchFilesMock).toHaveBeenCalledTimes(2);
    } finally {
      releaseOld();
      await Promise.allSettled([oldPromise, freshPromise]);
    }
  });
  it('does not cache a files background refresh after its generation closes before commit', async () => {
    let clock = 10_000;
    let resolveBg!: (r: FetchGitHubPullRequestFilesResult) => void;
    let guardOpen = true;
    const guard: WorkspaceGenerationGuard = {
      id: 'toggle-guard',
      get closed() {
        return !guardOpen;
      },
      assertOpen() {
        if (!guardOpen) throw new Error('generation closed');
      },
      close() {
        guardOpen = false;
      },
    };
    fetchFilesMock
      .mockResolvedValueOnce(makeFilesResult('1'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveBg = resolve;
          }),
      )
      .mockResolvedValueOnce(makeFilesResult('2'));
    const { app } = mount(
      createWorkspaceRegistry([
        makeRuntime('primary', '/work/files-commit-guard', {
          generationGuard: guard,
        }),
      ]),
      {
        fetchViewedFiles: unavailableViewedFiles,
        now: () => clock,
      },
    );
    const first = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );
    expect(first.status).toBe(200);
    expect(first.body.headSha).toBe('1'.repeat(40));
    clock = 45_000;
    const stale = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );
    expect(stale.status).toBe(200);
    expect(stale.body.headSha).toBe('1'.repeat(40));
    expect(fetchFilesMock).toHaveBeenCalledTimes(2);
    guardOpen = false;
    clock = 46_000;
    resolveBg(makeFilesResult('2'));
    await new Promise((r) => setTimeout(r, 10));
    guardOpen = true;
    clock = 47_000;
    const afterClosedGeneration = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );
    expect(afterClosedGeneration.status).toBe(200);
    expect(afterClosedGeneration.body.headSha).toBe('1'.repeat(40));
    expect(fetchFilesMock).toHaveBeenCalledTimes(3);
  });
  it('does not start a background viewed lookup after runtime trust is revoked', async () => {
    let clock = 10_000;
    let resolveBg!: (r: FetchGitHubPullRequestFilesResult) => void;
    const fetchViewedFiles = vi.fn().mockResolvedValue({
      kind: 'ok' as const,
      snapshot: {
        prNodeId: 'PR_kwDO42',
        url: 'https://github.com/org/repo/pull/42',
        headSha: '1'.repeat(40),
        files: [{ path: '1.ts', viewedState: 'UNVIEWED' as const }],
        truncated: false,
      },
    });
    fetchFilesMock
      .mockResolvedValueOnce(makeFilesResult('1'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveBg = resolve;
          }),
      );
    const registry = createWorkspaceRegistry([
      makeRuntime('primary', '/work/trust-revoked-bg'),
    ]);
    const { app } = mount(registry, {
      fetchViewedFiles,
      now: () => clock,
    });
    const first = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );
    expect(first.status).toBe(200);
    expect(fetchViewedFiles).toHaveBeenCalledTimes(1);
    clock = 45_000;
    const stale = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );
    expect(stale.status).toBe(200);
    await vi.waitFor(() => expect(fetchFilesMock).toHaveBeenCalledTimes(2));
    const entry = registry.getEntryByWorkspaceId('primary')!;
    expect(registry.beginReplacement(entry, 'rev-2')).toBe(true);
    registry.activateReplacement(
      entry,
      makeRuntime('primary', '/work/trust-revoked-bg', { trusted: false }),
      'rev-2',
    );
    const blocked = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );
    expect(blocked.status).toBe(403);
    resolveBg(makeFilesResult('2'));
    await new Promise((r) => setTimeout(r, 15));
    expect(fetchViewedFiles).toHaveBeenCalledTimes(1);
  });
  it('still returns merged viewed state when onViewedFilesResolved throws', async () => {
    const headSha = 'z'.repeat(40);
    fetchFilesMock.mockResolvedValueOnce({
      kind: 'ok',
      files: {
        files: [{ path: 'z.ts', additions: 1, deletions: 0 }],
        hiddenCount: 0,
        additions: 1,
        deletions: 0,
        headSha,
      },
    });
    let callbackCalled = false;
    const { app } = mount('/work/viewed-callback-throws', {
      fetchViewedFiles: vi.fn().mockResolvedValue({
        kind: 'ok' as const,
        snapshot: {
          prNodeId: 'PR_kwDO42',
          url: 'https://github.com/org/repo/pull/42',
          headSha,
          files: [{ path: 'z.ts', viewedState: 'UNVIEWED' as const }],
          truncated: false,
        },
      }),
      onViewedFilesResolved: () => {
        callbackCalled = true;
        throw new Error('cache write failed');
      },
    });
    const res = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );
    expect(callbackCalled).toBe(true);
    expect(res.status).toBe(200);
    expect(res.body.viewedStateStatus).toBe('available');
    expect(res.body.prNodeId).toBe('PR_kwDO42');
    expect(res.body.files).toEqual([
      { path: 'z.ts', additions: 1, deletions: 0, viewedState: 'UNVIEWED' },
    ]);
  });
  it('uses a per-request scope for linked worktrees with hidden git config', async () => {
    await withTempDir('pr-scope-unresolved-', async (dir) => {
      const cfg =
        '[remote "origin"]\n\turl = https://github.com/org/a.git\n[include]\n\tpath = extra.inc\n';
      writeGitConfig(dir, cfg);
      const worktreeDir = path.join(dir, 'wt');
      fs.mkdirSync(worktreeDir);
      fs.writeFileSync(
        path.join(worktreeDir, '.git'),
        `gitdir: ${path.join(dir, '.git')}\n`,
      );
      fetchFilesMock
        .mockResolvedValueOnce(makeFilesResult('1'))
        .mockResolvedValueOnce(makeFilesResult('2'));
      const { app } = mount(worktreeDir, {
        fetchViewedFiles: unavailableViewedFiles,
      });
      const first = await request(app).get(
        '/workspaces/primary/github/prs/42/files',
      );
      writeGitConfig(dir, cfg.replace('/a.git', '/b.git'));
      const second = await request(app)
        .get('/workspaces/primary/github/prs/42/files')
        .set('If-None-Match', first.headers['etag']!);
      expect(second.status).toBe(200);
      expect(second.body.headSha).toBe('2'.repeat(40));
      expect(fetchFilesMock).toHaveBeenCalledTimes(2);
    });
  });
  it('keeps an explicit repository selector out of local remote scope resolution', async () => {
    await withTempDir('pr-scope-explicit-', async (dir) => {
      writeGitConfig(
        dir,
        '[remote "origin"]\n\turl = https://github.com/org/a.git\n',
      );
      expect(await resolveWorkspacePrRepositoryScope(dir, 'org/b', {})).toBe(
        'explicit:org/b',
      );
      expect(await resolveWorkspacePrRepositoryScope(dir, undefined, {})).toBe(
        'inferred:github.com/org/a',
      );
    });
  });
  it('skips viewed enrichment when its in-flight files entry was invalidated', async () => {
    let resolveFiles!: (v: FetchGitHubPullRequestFilesResult) => void;
    fetchFilesMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFiles = resolve;
        }),
    );
    const fetchViewedFiles = vi.fn().mockResolvedValue({
      kind: 'ok' as const,
      snapshot: {
        prNodeId: 'PR_kwDO42',
        url: 'https://github.com/org/repo/pull/42',
        headSha: '1'.repeat(40),
        files: [{ path: '1.ts', viewedState: 'UNVIEWED' as const }],
        truncated: false,
      },
    });
    const { app, invalidatePrFiles } = mount('/work/inflight-invalidated', {
      fetchViewedFiles,
    });
    const pending = request(app)
      .get('/workspaces/primary/github/prs/42/files')
      .then((res) => res);
    await vi.waitFor(() => expect(fetchFilesMock).toHaveBeenCalledTimes(1));
    invalidatePrFiles('/work/inflight-invalidated', 42);
    resolveFiles(makeFilesResult('1'));
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.body.viewedStateStatus).toBe('unavailable');
    expect(fetchViewedFiles).not.toHaveBeenCalled();
  });
  it('re-checks the files generation guard after scope resolution before fetching', async () => {
    const { app } = mount(
      createWorkspaceRegistry([
        makeRuntime('primary', '/work/files-scope-guard', {
          generationGuard: closedOnCall(3),
        }),
      ]),
      { fetchViewedFiles: unavailableViewedFiles },
    );
    const res = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );
    expect(res.status).toBe(503);
    expect(fetchFilesMock).not.toHaveBeenCalled();
  });
  it('discards a mid-request inferred files result and keeps explicit repo separate', async () => {
    await withTempDir('pr-scope-mid-switch-', async (dir) => {
      const cfg = (name: string) =>
        `[remote "origin"]\n\turl = https://github.com/org/${name}.git\n`;
      writeGitConfig(dir, cfg('a'));
      fetchFilesMock
        .mockImplementationOnce(async () => {
          writeGitConfig(dir, cfg('b'));
          const base = makeFilesResult('1');
          return {
            ...base,
            files: {
              ...base.files,
              prUrl: 'https://github.com/org/b/pull/42',
            },
          };
        })
        .mockResolvedValueOnce({
          ...makeFilesResult('2'),
          files: {
            ...makeFilesResult('2').files,
            prUrl: 'https://github.com/org/a/pull/42',
          },
        });
      const { app } = mount(dir, { fetchViewedFiles: unavailableViewedFiles });
      const first = await request(app).get(
        '/workspaces/primary/github/prs/42/files',
      );
      expect(first.status).toBe(502);
      const second = await request(app).get(
        '/workspaces/primary/github/prs/42/files?repo=github.com%2Forg%2Fa',
      );
      expect(second.status).toBe(200);
      expect(second.body.headSha).toBe('2'.repeat(40));
      expect(fetchFilesMock).toHaveBeenCalledTimes(2);
    });
  });
  it('discards a mid-request PR list result and scopes the list cache across an in-place remote switch', async () => {
    await withTempDir('pr-list-scope-switch-', async (dir) => {
      const cfg = (name: string) =>
        `[remote "origin"]\n\turl = https://github.com/org/${name}.git\n`;
      writeGitConfig(dir, cfg('a'));
      const prIn = (name: string) => ({
        ...PR_V1,
        url: `https://github.com/org/${name}/pull/42`,
      });
      fetchPrsMock
        .mockImplementationOnce(async () => {
          writeGitConfig(dir, cfg('b'));
          return { kind: 'ok' as const, pullRequests: [prIn('a')] };
        })
        .mockResolvedValueOnce({
          kind: 'ok' as const,
          pullRequests: [prIn('a')],
        })
        .mockResolvedValueOnce({
          kind: 'ok' as const,
          pullRequests: [prIn('b')],
        });
      const { app } = mount(dir);
      const midSwitch = await request(app).get(
        '/workspaces/primary/github/prs',
      );
      expect(midSwitch.status).toBe(502);
      writeGitConfig(dir, cfg('a'));
      const first = await request(app).get('/workspaces/primary/github/prs');
      expect(first.body.pullRequests[0].url).toContain('/org/a/');
      writeGitConfig(dir, cfg('b'));
      const second = await request(app)
        .get('/workspaces/primary/github/prs')
        .set('If-None-Match', first.headers['etag']!);
      expect(second.status).toBe(200);
      expect(second.body.pullRequests[0].url).toContain('/org/b/');
      expect(fetchPrsMock).toHaveBeenCalledTimes(3);
    });
  });
  it('rejects an implicit viewed write after a mid-request remote switch and writes explicit repo A', async () => {
    await withTempDir('pr-viewed-mid-switch-', async (repoDir) => {
      const cfg = '[remote "origin"]\n\turl = https://github.com/org/a.git\n';
      fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, '.git', 'config'), cfg);
      let resolveUrl!: (value: unknown) => void;
      const resolvePullRequestUrl = vi.fn().mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveUrl = resolve;
          }),
      );
      const setFileViewedState = vi.fn().mockResolvedValue({
        kind: 'ok',
        path: 'src/a.ts',
        viewed: true,
        viewedState: 'VIEWED',
        prNodeId: 'PR_kwDO42',
      });
      const app = express();
      app.use(express.json());
      registerWorkspaceGitHubPrViewedRoutes(app, {
        workspaceRegistry: createWorkspaceRegistry([
          makeRuntime('primary', repoDir),
        ]),
        sendBridgeError,
        mutate: passthroughMutate,
        resolvePullRequestUrl,
        resolvePrNodeId: vi.fn().mockResolvedValue({
          kind: 'ok',
          prNodeId: 'PR_kwDO42',
        }),
        setFileViewedState,
      });
      const pending = request(app)
        .post('/workspaces/primary/github/prs/42/files/viewed')
        .send({ path: 'src/a.ts', viewed: true })
        .then((res) => res);
      await vi.waitFor(() =>
        expect(resolvePullRequestUrl).toHaveBeenCalledTimes(1),
      );
      fs.writeFileSync(
        path.join(repoDir, '.git', 'config'),
        cfg.replace('/org/a.git', '/org/b.git'),
      );
      resolveUrl({
        kind: 'ok',
        number: 42,
        url: 'https://github.com/org/b/pull/42',
        state: 'open',
        host: 'github.com',
      });
      const first = await pending;
      expect(first.status).toBe(409);
      expect(setFileViewedState).not.toHaveBeenCalled();
      const second = await request(app)
        .post('/workspaces/primary/github/prs/42/files/viewed')
        .send({
          path: 'src/a.ts',
          viewed: true,
          repo: 'github.com/org/a',
        });
      expect(second.status).toBe(200);
      expect(setFileViewedState).toHaveBeenCalledWith(
        'https://github.com/org/a/pull/42',
        repoDir,
        expect.objectContaining({ prNodeId: 'PR_kwDO42' }),
      );
    });
  });

  it('re-checks the viewed generation guard after scope resolution before resolving URLs', async () => {
    const resolvePullRequestUrl = vi.fn().mockResolvedValue({
      kind: 'ok' as const,
      url: 'https://github.com/org/repo/pull/42',
      host: 'github.com',
    });
    const app = express();
    app.use(express.json());
    registerWorkspaceGitHubPrViewedRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('primary', '/work/viewed-scope-guard', {
          generationGuard: closedOnCall(3),
        }),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
      resolvePullRequestUrl,
    });
    const res = await request(app)
      .post('/workspaces/primary/github/prs/42/files/viewed')
      .send({ path: 'src/a.ts', viewed: true });
    expect(res.status).toBe(503);
    expect(resolvePullRequestUrl).not.toHaveBeenCalled();
  });
  it('discards a files result after its viewed enrichment observes a remote switch', async () => {
    await withTempDir('pr-files-viewed-switch-', async (dir) => {
      const cfg = (name: string) =>
        `[remote "origin"]\n\turl = https://github.com/org/${name}.git\n`;
      writeGitConfig(dir, cfg('a'));
      const withUrl = (name: string, sha: string) => {
        const base = makeFilesResult(sha);
        return {
          ...base,
          files: {
            ...base.files,
            prUrl: `https://github.com/org/${name}/pull/42`,
          },
        };
      };
      fetchFilesMock
        .mockResolvedValueOnce(withUrl('a', '1'))
        .mockResolvedValueOnce(withUrl('b', '2'));
      const fetchViewedFiles = vi.fn(async () => {
        writeGitConfig(dir, cfg('b'));
        return {
          kind: 'ok' as const,
          snapshot: {
            prNodeId: 'PR_A',
            url: 'https://github.com/org/a/pull/42',
            headSha: '1'.repeat(40),
            files: [{ path: '1.ts', viewedState: 'UNVIEWED' as const }],
            truncated: false,
          },
        };
      });
      const { app } = mount(dir, { fetchViewedFiles });
      const first = await request(app).get(
        '/workspaces/primary/github/prs/42/files',
      );
      expect(first.status).toBe(502);
      const second = await request(app).get(
        '/workspaces/primary/github/prs/42/files',
      );
      expect(second.status).toBe(200);
      expect(second.body.headSha).toBe('2'.repeat(40));
      expect(fetchViewedFiles).toHaveBeenCalledTimes(2);
    });
  });
});
