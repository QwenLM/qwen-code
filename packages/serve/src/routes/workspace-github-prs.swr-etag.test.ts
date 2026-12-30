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
import { gzipJsonResponses } from '../gzip-response.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  WorkspaceGenerationClosedError,
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceGenerationGuard,
  type WorkspaceRegistry,
} from '../workspace-registry.js';
import {
  registerWorkspaceQualifiedGitHubPrsRoutes,
  repositoryScopeResolvesSameRepo,
  repositoryScopeStillCurrent,
  resolveWorkspacePrRepositoryScope,
} from './workspace-github-prs.js';
import { registerWorkspaceGitHubPrViewedRoutes } from './workspace-github-pr-viewed.js';
import {
  makeRuntime as makeBaseRuntime,
  passthroughMutate,
  samplePullRequest as PR_V1,
} from './workspace-github-pr-decision.test-helper.js';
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
const PR_V2 = { ...PR_V1, title: 'PR v2', updatedAt: 1_800_000_100 };
const makeFilesResult = (
  headSha: string,
  filePath = `${headSha}.ts`,
  additions = 1,
  deletions = 0,
): Extract<FetchGitHubPullRequestFilesResult, { kind: 'ok' }> => ({
  kind: 'ok',
  files: {
    files: [{ path: filePath, additions, deletions }],
    hiddenCount: 0,
    additions,
    deletions,
    headSha: headSha.repeat(40),
  },
});
const withPrUrl = (name: string, sha: string) => {
  const base = makeFilesResult(sha);
  return {
    ...base,
    files: {
      ...base.files,
      prUrl: `https://github.com/org/${name}/pull/42`,
    },
  };
};
const configFor = (name: string) =>
  `[remote "origin"]\n\turl = https://github.com/org/${name}.git\n`;
const unavailableViewedFiles = vi.fn().mockResolvedValue({
  kind: 'error' as const,
  reason: 'failed' as const,
  message: 'unavailable',
});
const viewedSnapshot = (
  overrides: {
    prNodeId?: string;
    url?: string;
    headSha?: string;
    path?: string;
  } = {},
) => ({
  kind: 'ok' as const,
  snapshot: {
    prNodeId: overrides.prNodeId ?? 'PR_kwDO42',
    url: overrides.url ?? 'https://github.com/org/repo/pull/42',
    headSha: overrides.headSha ?? '1'.repeat(40),
    files: [
      {
        path: overrides.path ?? '1.ts',
        viewedState: 'UNVIEWED' as const,
      },
    ],
    truncated: false,
  },
});
const makeRuntime = (
  workspaceId: string,
  workspaceCwd: string,
  options: {
    generationGuard?: ReturnType<typeof createWorkspaceGenerationGuard>;
    effectiveEnv?: Record<string, string | undefined>;
    trusted?: boolean;
  } = {},
) =>
  makeBaseRuntime(workspaceCwd, {
    workspaceId,
    primary: workspaceId === 'primary',
    trusted: options.trusted ?? true,
    ...(options.generationGuard !== undefined
      ? { generationGuard: options.generationGuard }
      : {}),
    ...(options.effectiveEnv !== undefined
      ? { env: options.effectiveEnv }
      : {}),
  });
type PrsRouteDeps = Parameters<
  typeof registerWorkspaceQualifiedGitHubPrsRoutes
>[1];
function mount(
  target: string | WorkspaceRegistry,
  overrides: Partial<Omit<PrsRouteDeps, 'workspaceRegistry'>> = {},
  gzip = false,
) {
  const app = express();
  if (gzip) app.use(gzipJsonResponses());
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
const getFiles = (app: express.Express, qs = '') =>
  request(app).get(`/workspaces/primary/github/prs/42/files${qs}`);
const getPrs = (app: express.Express, qs = '') =>
  request(app).get(`/workspaces/primary/github/prs${qs}`);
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
    const { app } = mount(
      '/work/swr-prs',
      {
        cacheTtlMs: 30_000,
        staleTtlMs: 300_000,
        now: () => clock,
      },
      true,
    );
    const first = await request(app).get('/workspaces/primary/github/prs');
    expect(first.status).toBe(200);
    expect(first.headers['etag']).toMatch(/^W\/"pr-[0-9a-f]{24}"$/);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body.pullRequests).toEqual([PR_V1]);
    expect(fetchPrsMock).toHaveBeenCalledTimes(1);
    const notMod = await getPrs(app)
      .set('If-None-Match', first.headers['etag']!)
      .set('Cache-Control', 'no-cache');
    expect(notMod.status).toBe(304);
    expect(notMod.headers['etag']).toBe(first.headers['etag']);
    expect(notMod.text).toBe('');
    expect(fetchPrsMock).toHaveBeenCalledTimes(1);
    clock = 45_000;
    const staleA = await request(app).get('/workspaces/primary/github/prs');
    const staleB = await getPrs(app).set(
      'If-None-Match',
      first.headers['etag']!,
    );
    expect(staleA.status).toBe(200);
    expect(staleA.body.pullRequests).toEqual([PR_V1]);
    expect(staleA.body.fetchedAt).toBe(10_000);
    expect(staleB.status).toBe(304);
    expect(fetchPrsMock).toHaveBeenCalledTimes(2);
    clock = 46_000;
    resolveBg({ kind: 'ok', pullRequests: [PR_V2] });
    await new Promise((r) => setTimeout(r, 10));
    const updated = await getPrs(app).set(
      'If-None-Match',
      first.headers['etag']!,
    );
    expect(updated.status).toBe(200);
    expect(updated.body.pullRequests).toEqual([PR_V2]);
    expect(updated.body.fetchedAt).toBe(46_000);
    expect(updated.headers['etag']).not.toBe(first.headers['etag']);
    expect(fetchPrsMock).toHaveBeenCalledTimes(2);
    clock = 47_000;
    const forced = await request(app).get(
      '/workspaces/primary/github/prs?refresh=1',
    );
    expect(forced.status).toBe(200);
    expect(forced.body.fetchedAt).toBe(47_000);
    expect(fetchPrsMock).toHaveBeenCalledTimes(3);
    const bigPr = { ...PR_V1, title: 'x'.repeat(1_500) };
    fetchPrsMock.mockResolvedValueOnce({ kind: 'ok', pullRequests: [bigPr] });
    clock = 377_000;
    const compressed = await getPrs(app).set('Accept-Encoding', 'gzip');
    expect(compressed.headers['content-encoding']).toBe('gzip');
    expect(compressed.headers['etag']).toMatch(/^W\/"pr-[0-9a-f]{24}"$/);
    expect(compressed.body.fetchedAt).toBe(377_000);
    const gzipNotMod = await getPrs(app)
      .set('Accept-Encoding', 'gzip')
      .set('If-None-Match', compressed.headers['etag']!);
    expect(gzipNotMod.status).toBe(304);
    expect(fetchPrsMock).toHaveBeenCalledTimes(4);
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
    const afterInvalidate = await getPrs(app);
    expect(afterInvalidate.status).toBe(200);
    expect(afterInvalidate.body.pullRequests).toEqual([PR_V1]);
    expect(fetchPrsMock).toHaveBeenCalledTimes(3);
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
    const filesV1 = makeFilesResult('1', 'a.ts', 2, 1);
    const filesV2 = makeFilesResult('2', 'b.ts', 5, 0);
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
    const first = await getFiles(app);
    expect(first.status).toBe(200);
    expect(first.headers['etag']).toMatch(/^W\/"pr-[0-9a-f]{24}"$/);
    expect(first.body.headSha).toBe('1'.repeat(40));
    const notMod = await getFiles(app).set(
      'If-None-Match',
      first.headers['etag']!,
    );
    expect(notMod.status).toBe(304);
    expect(fetchFilesMock).toHaveBeenCalledTimes(1);
    clock = 40_000;
    const stale = await getFiles(app);
    expect(stale.status).toBe(200);
    expect(stale.body.headSha).toBe('1'.repeat(40));
    expect(fetchFilesMock).toHaveBeenCalledTimes(2);
    resolveBg(filesV2);
    await new Promise((r) => setTimeout(r, 10));
    const afterBg = await getFiles(app).set(
      'If-None-Match',
      first.headers['etag']!,
    );
    expect(afterBg.status).toBe(200);
    expect(afterBg.body.headSha).toBe('2'.repeat(40));
    expect(afterBg.headers['etag']).not.toBe(first.headers['etag']);
    invalidatePrsCache('/work/swr-files', 42);
    const reloaded = await getFiles(app);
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
  it('does not reuse previous runtime generation caches after replacement', async () => {
    const clock = 10_000;
    fetchPrsMock
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR_V1] })
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR_V2] });
    fetchFilesMock
      .mockResolvedValueOnce(makeFilesResult('1'))
      .mockResolvedValueOnce(makeFilesResult('2'));
    const registry = createWorkspaceRegistry([
      makeRuntime('primary', '/work/replaced-runtime'),
    ]);
    const { app } = mount(registry, {
      cacheTtlMs: 30_000,
      staleTtlMs: 300_000,
      now: () => clock,
      fetchViewedFiles: unavailableViewedFiles,
    });
    const firstPrs = await request(app).get('/workspaces/primary/github/prs');
    const firstFiles = await getFiles(app);
    expect(firstPrs.status).toBe(200);
    expect(firstPrs.body.pullRequests).toEqual([PR_V1]);
    expect(firstFiles.status).toBe(200);
    expect(firstFiles.body.headSha).toBe('1'.repeat(40));
    replacePrimaryRuntime(registry, '/work/replaced-runtime', 'rev-2');
    const secondPrs = await request(app).get('/workspaces/primary/github/prs');
    const secondFiles = await getFiles(app);
    expect(secondPrs.status).toBe(200);
    expect(secondPrs.body.pullRequests).toEqual([PR_V2]);
    expect(secondFiles.status).toBe(200);
    expect(secondFiles.body.headSha).toBe('2'.repeat(40));
    expect(fetchPrsMock).toHaveBeenCalledTimes(2);
    expect(fetchFilesMock).toHaveBeenCalledTimes(2);
  });
  const runInFlightReplacement = async (
    mock: typeof fetchPrsMock | typeof fetchFilesMock,
    path: string,
    workspaceCwd: string,
    revision: string,
    mountExtra: Parameters<typeof mount>[1],
    oldValue: unknown,
    newValue: unknown,
    expectFresh: (res: request.Response) => void,
  ) => {
    const mockFn = mock as unknown as {
      mockImplementationOnce(fn: () => Promise<unknown>): unknown;
      mockResolvedValueOnce(value: unknown): unknown;
    };
    let resolveOld!: (value: unknown) => void;
    mockFn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOld = resolve;
        }),
    );
    mockFn.mockResolvedValueOnce(newValue);
    const registry = createWorkspaceRegistry([
      makeRuntime('primary', workspaceCwd),
    ]);
    const { app } = mount(registry, mountExtra);
    const oldPromise = request(app)
      .get(path)
      .then((res) => res)
      .catch(() => undefined);
    await vi.waitFor(() => expect(mockFn).toHaveBeenCalledTimes(1));
    replacePrimaryRuntime(registry, workspaceCwd, revision);
    const freshPromise = request(app)
      .get(path)
      .then((res) => res);
    const releaseOld = () => resolveOld(oldValue);
    try {
      await vi.waitFor(() => expect(mockFn).toHaveBeenCalledTimes(2), {
        timeout: 2000,
      });
      releaseOld();
      const fresh = await freshPromise;
      expect(fresh.status).toBe(200);
      expectFresh(fresh);
      expect(mockFn).toHaveBeenCalledTimes(2);
    } finally {
      releaseOld();
      await Promise.allSettled([oldPromise, freshPromise]);
    }
  };
  it('does not join in-flight loads from a replaced runtime generation', async () => {
    await runInFlightReplacement(
      fetchPrsMock,
      '/workspaces/primary/github/prs',
      '/work/inflight-list-runtime',
      'rev-inflight-list',
      {},
      { kind: 'ok', pullRequests: [PR_V1] },
      { kind: 'ok', pullRequests: [PR_V2] },
      (fresh) => expect(fresh.body.pullRequests).toEqual([PR_V2]),
    );
    await runInFlightReplacement(
      fetchFilesMock,
      '/workspaces/primary/github/prs/42/files',
      '/work/inflight-files-runtime',
      'rev-inflight-files',
      { fetchViewedFiles: unavailableViewedFiles },
      makeFilesResult('1'),
      makeFilesResult('2'),
      (fresh) => expect(fresh.body.headSha).toBe('2'.repeat(40)),
    );
  });
  it('does not commit background files refresh after generation close or trust revocation', async () => {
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
    const firstFetch = () =>
      fetchFilesMock
        .mockResolvedValueOnce(makeFilesResult('1'))
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveBg = resolve;
            }),
        );
    firstFetch().mockResolvedValueOnce(makeFilesResult('2'));
    const { app } = mount(
      createWorkspaceRegistry([
        makeRuntime('primary', '/work/files-commit-guard', {
          generationGuard: guard,
        }),
      ]),
      { fetchViewedFiles: unavailableViewedFiles, now: () => clock },
    );
    expect((await getFiles(app)).body.headSha).toBe('1'.repeat(40));
    clock = 45_000;
    expect((await getFiles(app)).body.headSha).toBe('1'.repeat(40));
    expect(fetchFilesMock).toHaveBeenCalledTimes(2);
    guardOpen = false;
    clock = 46_000;
    resolveBg(makeFilesResult('2'));
    await new Promise((r) => setTimeout(r, 10));
    guardOpen = true;
    clock = 47_000;
    const afterClosedGeneration = await getFiles(app);
    expect(afterClosedGeneration.status).toBe(200);
    expect(afterClosedGeneration.body.headSha).toBe('1'.repeat(40));
    expect(fetchFilesMock).toHaveBeenCalledTimes(3);
    fetchFilesMock.mockReset();
    firstFetch();
    clock = 10_000;
    const fetchViewedFiles = vi.fn().mockResolvedValue(viewedSnapshot());
    const registry = createWorkspaceRegistry([
      makeRuntime('primary', '/work/trust-revoked-bg'),
    ]);
    const { app: trustApp } = mount(registry, {
      fetchViewedFiles,
      now: () => clock,
    });
    expect((await getFiles(trustApp)).status).toBe(200);
    expect(fetchViewedFiles).toHaveBeenCalledTimes(1);
    clock = 45_000;
    expect((await getFiles(trustApp)).status).toBe(200);
    await vi.waitFor(() => expect(fetchFilesMock).toHaveBeenCalledTimes(2));
    const entry = registry.getEntryByWorkspaceId('primary')!;
    expect(registry.beginReplacement(entry, 'rev-2')).toBe(true);
    registry.activateReplacement(
      entry,
      makeRuntime('primary', '/work/trust-revoked-bg', { trusted: false }),
      'rev-2',
    );
    expect((await getFiles(trustApp)).status).toBe(403);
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
      fetchViewedFiles: vi
        .fn()
        .mockResolvedValue(viewedSnapshot({ headSha, path: 'z.ts' })),
      onViewedFilesResolved: () => {
        callbackCalled = true;
        throw new Error('cache write failed');
      },
    });
    const res = await getFiles(app);
    expect(callbackCalled).toBe(true);
    expect(res.status).toBe(200);
    expect(res.body.viewedStateStatus).toBe('available');
    expect(res.body.prNodeId).toBe('PR_kwDO42');
    expect(res.body.files).toEqual([
      { path: 'z.ts', additions: 1, deletions: 0, viewedState: 'UNVIEWED' },
    ]);
  });
  it('scopes linked worktree resolution per request and keeps explicit selectors host-canonical', async () => {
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
      let name = 'a';
      fetchFilesMock
        .mockResolvedValueOnce(withPrUrl('a', '1'))
        .mockResolvedValueOnce(withPrUrl('b', '2'));
      const { app } = mount(worktreeDir, {
        resolvePullRequestUrl: async () => ({
          kind: 'ok',
          url: `https://github.com/org/${name}/pull/42`,
          host: 'github.com',
          number: 42,
          state: 'open',
        }),
        fetchViewedFiles: unavailableViewedFiles,
      });
      const first = await getFiles(app);
      expect((await getFiles(app)).status).toBe(200);
      expect(fetchFilesMock).toHaveBeenCalledTimes(1);
      name = 'b';
      writeGitConfig(dir, cfg.replace('/a.git', '/b.git'));
      const second = await getFiles(app).set(
        'If-None-Match',
        first.headers['etag']!,
      );
      expect(second.status).toBe(200);
      expect(second.body.headSha).toBe('2'.repeat(40));
      expect(fetchFilesMock).toHaveBeenCalledTimes(2);
      const scope = () =>
        resolveWorkspacePrRepositoryScope(worktreeDir, undefined, {});
      const scopeBefore = await scope();
      fs.writeFileSync(path.join(dir, '.git', 'extra.inc'), configFor('c'));
      expect(
        await repositoryScopeStillCurrent(worktreeDir, scopeBefore, {}),
      ).toBe(false);
      writeGitConfig(
        dir,
        '[remote "origin"]\n\turl = https://github.com/org/a.git\n',
      );
      const scopes: Array<
        [string | undefined, Record<string, string>, string]
      > = [
        ['org/b', {}, 'explicit:github.com/org/b'],
        [
          'org/b',
          { GH_HOST: 'ghe.example.com' },
          'explicit:ghe.example.com/org/b',
        ],
        ['ghe.example.com/org/b', {}, 'explicit:ghe.example.com/org/b'],
        [undefined, {}, 'inferred:github.com/org/a'],
      ];
      for (const [repo, env, expected] of scopes) {
        expect(await resolveWorkspacePrRepositoryScope(dir, repo, env)).toBe(
          expected,
        );
      }
      expect([
        repositoryScopeResolvesSameRepo(
          'explicit:github.com/org/a',
          'inferred:ghe.example.com/org/a',
        ),
        repositoryScopeResolvesSameRepo(
          'explicit:org/a',
          'inferred:ghe.example.com/org/a',
        ),
        repositoryScopeResolvesSameRepo(
          'explicit:github.com/org/a',
          'inferred:github.com/org/a',
        ),
      ]).toEqual([false, false, true]);
    });
  });
  it('changes hidden-config scope across includeIf branch conditions', async () => {
    await withTempDir('pr-scope-includeif-', async (dir) => {
      const scope = () => resolveWorkspacePrRepositoryScope(dir, undefined, {});
      const sameRepo = repositoryScopeResolvesSameRepo;
      writeGitConfig(dir, '[includeIf "onbranch:main"]\n\tpath = main.inc\n');
      const head = path.join(dir, '.git', 'HEAD');
      fs.writeFileSync(head, 'ref: refs/heads/main\n');
      const mainScope = await scope();
      fs.writeFileSync(head, 'ref: refs/heads/release\n');
      const releaseScope = await scope();
      expect(await repositoryScopeStillCurrent(dir, mainScope, {})).toBe(false);
      expect(sameRepo(mainScope, releaseScope)).toBe(false);
      writeGitConfig(dir, '[includeIf "hasconfig:remote.*.url:x"]\n\tpath=x\n');
      const randomA = await scope();
      const randomB = await scope();
      expect(randomA).not.toBe(randomB);
      expect(await repositoryScopeStillCurrent(dir, randomA, {})).toBe(true);
      expect(sameRepo(randomA, randomB)).toBe(true);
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
    const fetchViewedFiles = vi.fn().mockResolvedValue(viewedSnapshot());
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
  it('re-checks the generation guard after scope resolution before fetching or resolving URLs', async () => {
    const filesApp = mount(
      createWorkspaceRegistry([
        makeRuntime('primary', '/work/files-scope-guard', {
          generationGuard: closedOnCall(3),
        }),
      ]),
      { fetchViewedFiles: unavailableViewedFiles },
    ).app;
    expect((await getFiles(filesApp)).status).toBe(503);
    expect(fetchFilesMock).not.toHaveBeenCalled();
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
  it('discards mid-request inferred files and list results across remote switches', async () => {
    await withTempDir('pr-mid-switch-', async (dir) => {
      const prIn = (name: string) => ({
        ...PR_V1,
        url: `https://github.com/org/${name}/pull/42`,
      });
      writeGitConfig(dir, configFor('a'));
      fetchFilesMock
        .mockImplementationOnce(async () => {
          writeGitConfig(dir, configFor('b'));
          return withPrUrl('b', '1');
        })
        .mockResolvedValueOnce(withPrUrl('a', '2'));
      const { app } = mount(dir, { fetchViewedFiles: unavailableViewedFiles });
      const midSwitchFiles = await getFiles(app);
      expect(midSwitchFiles.status).toBe(409);
      expect(midSwitchFiles.body.code).toBe('github_repository_changed');
      const explicit = await getFiles(app, '?repo=github.com%2Forg%2Fa');
      expect(explicit.status).toBe(200);
      expect(explicit.body.headSha).toBe('2'.repeat(40));
      expect(fetchFilesMock).toHaveBeenCalledTimes(2);
      fetchFilesMock.mockReset();
      writeGitConfig(dir, configFor('a'));
      fetchPrsMock
        .mockImplementationOnce(async () => {
          writeGitConfig(dir, configFor('b'));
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
      const listApp = mount(dir).app;
      const midSwitch = await request(listApp).get(
        '/workspaces/primary/github/prs',
      );
      expect(midSwitch.status).toBe(502);
      writeGitConfig(dir, configFor('a'));
      const first = await request(listApp).get(
        '/workspaces/primary/github/prs',
      );
      expect(first.body.pullRequests[0].url).toContain('/org/a/');
      writeGitConfig(dir, configFor('b'));
      const second = await getPrs(listApp).set(
        'If-None-Match',
        first.headers['etag']!,
      );
      expect(second.status).toBe(200);
      expect(second.body.pullRequests[0].url).toContain('/org/b/');
      expect(fetchPrsMock).toHaveBeenCalledTimes(3);
    });
  });
  it('rejects an implicit viewed write after a mid-request remote switch and writes explicit repo A', async () => {
    await withTempDir('pr-viewed-mid-switch-', async (repoDir) => {
      const cfg = configFor('a');
      writeGitConfig(repoDir, cfg);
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
      writeGitConfig(repoDir, cfg.replace('/org/a.git', '/org/b.git'));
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
  it('discards a files result after its viewed enrichment observes a remote switch', async () => {
    await withTempDir('pr-files-viewed-switch-', async (dir) => {
      writeGitConfig(dir, configFor('a'));
      fetchFilesMock
        .mockResolvedValueOnce(withPrUrl('a', '1'))
        .mockResolvedValueOnce(withPrUrl('b', '2'));
      const fetchViewedFiles = vi.fn(async () => {
        writeGitConfig(dir, configFor('b'));
        return viewedSnapshot({
          prNodeId: 'PR_A',
          url: 'https://github.com/org/a/pull/42',
        });
      });
      const { app } = mount(dir, { fetchViewedFiles });
      const first = await getFiles(app);
      expect(first.status).toBe(409);
      expect(first.body.code).toBe('github_repository_changed');
      const second = await getFiles(app);
      expect(second.status).toBe(200);
      expect(second.body.headSha).toBe('2'.repeat(40));
      expect(fetchViewedFiles).toHaveBeenCalledTimes(2);
    });
  });
  it('does not cache a failed PR list result', async () => {
    fetchPrsMock
      .mockResolvedValueOnce({ kind: 'failed', message: 'x', gitRoot: '/w' })
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR_V1] });
    const { app } = mount('/w');
    expect((await getPrs(app)).status).toBe(502);
    expect((await getPrs(app)).body.pullRequests).toEqual([PR_V1]);
    expect(fetchPrsMock).toHaveBeenCalledTimes(2);
  });
});
