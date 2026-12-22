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
  FetchGitHubPullRequestFilesPageResult,
  GitHubPullRequestFileDiff,
  ResolveWorkspacePullRequestHeadResult,
} from '@qwen-code/qwen-code-core/utils/github-pr-file-diff.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  WORKSPACE_GITHUB_PR_FILE_DIFF_CAPABILITY,
  createWorkspacePrFileDiffCache,
  registerWorkspaceGitHubPrFileDiffRoutes,
  type WorkspaceGitHubPrFileDiffRouteDeps,
} from './workspace-github-pr-file-diff.js';
import { registerWorkspaceGitHubPrDecisionRoutes } from './workspace-github-pr-decision.js';
import { registerWorkspaceQualifiedGitHubPrsRoutes } from './workspace-github-prs.js';

const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/42';
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);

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

const okHead = (
  o: Partial<
    Extract<ResolveWorkspacePullRequestHeadResult, { kind: 'ok' }>
  > = {},
): ResolveWorkspacePullRequestHeadResult => ({
  kind: 'ok',
  number: 42,
  url: PR_URL,
  host: 'github.com',
  headSha: HEAD_A,
  ...o,
});

const sampleFile = (
  o: Partial<GitHubPullRequestFileDiff> = {},
): GitHubPullRequestFileDiff => ({
  path: 'src/app.ts',
  status: 'modified',
  additions: 2,
  deletions: 1,
  changes: 3,
  patch:
    '@@ -1,2 +1,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;',
  blobUrl: `https://github.com/QwenLM/qwen-code/blob/${HEAD_A}/src%2Fapp.ts`,
  ...o,
});

const okPage = (
  files: GitHubPullRequestFileDiff[],
  opts: {
    page?: number;
    hasMore?: boolean;
    observedBlobHeadSha?: string | null;
  } = {},
): FetchGitHubPullRequestFilesPageResult => {
  let derivedSha: string | undefined;
  if (opts.observedBlobHeadSha === undefined) {
    for (const f of files) {
      if (f.status === 'removed' || !f.blobUrl) continue;
      const m = /\/blob\/([0-9a-f]{40})\//i.exec(f.blobUrl);
      if (m?.[1]) {
        derivedSha = m[1].toLowerCase();
        break;
      }
    }
  } else if (opts.observedBlobHeadSha !== null) {
    derivedSha = opts.observedBlobHeadSha;
  }
  return {
    kind: 'ok',
    page: {
      page: opts.page ?? 1,
      files,
      hasMore: opts.hasMore ?? false,
      ...(derivedSha !== undefined ? { observedBlobHeadSha: derivedSha } : {}),
    },
  };
};

function createApp(
  opts: Partial<WorkspaceGitHubPrFileDiffRouteDeps> & {
    runtimes: WorkspaceRuntime[];
  },
) {
  const app = express();
  app.use(express.json());
  const resolvePullRequestHead = vi.fn(
    opts.resolvePullRequestHead ?? (async () => okHead()),
  );
  const fetchPullRequestFilesPage = vi.fn(
    opts.fetchPullRequestFilesPage ??
      (async () =>
        okPage([
          sampleFile(),
          sampleFile({
            path: 'src/other.ts',
            additions: 1,
            deletions: 0,
            changes: 1,
            patch: '@@ -1 +1,2 @@\n+export const y = 2;',
          }),
        ])),
  );
  const isAllowedHost = vi.fn(opts.isAllowedHost ?? (async () => true));
  const registry = createWorkspaceRegistry(opts.runtimes);
  registerWorkspaceGitHubPrFileDiffRoutes(app, {
    workspaceRegistry: registry,
    sendBridgeError,
    resolvePullRequestHead,
    fetchPullRequestFilesPage,
    isAllowedHost,
    ...(opts.cache !== undefined ? { cache: opts.cache } : {}),
    ...(opts.cacheTtlMs !== undefined ? { cacheTtlMs: opts.cacheTtlMs } : {}),
    ...(opts.maxCacheEntries !== undefined
      ? { maxCacheEntries: opts.maxCacheEntries }
      : {}),
    ...(opts.maxCacheTotalBytes !== undefined
      ? { maxCacheTotalBytes: opts.maxCacheTotalBytes }
      : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  });
  return {
    app,
    resolvePullRequestHead,
    fetchPullRequestFilesPage,
    isAllowedHost,
  };
}

let tempRoot: string;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-pr-file-diff-route-'));
});

afterEach(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe('workspace GitHub PR file diff route', () => {
  it('enforces selected-runtime ownership, trust boundary, and generation guard', async () => {
    expect(WORKSPACE_GITHUB_PR_FILE_DIFF_CAPABILITY).toBe(
      'workspace_github_pr_file_diff',
    );
    const primary = makeRuntime(tempRoot, 'primary', true, true);
    const untrusted = makeRuntime(tempRoot, 'untrusted', false, false);
    const draining = makeRuntime(tempRoot, 'draining', false, true, true);
    const secondary = makeRuntime(tempRoot, 'secondary', false, true);
    const { app, resolvePullRequestHead } = createApp({
      runtimes: [primary, untrusted, draining, secondary],
    });

    const missingWs = await request(app).get(
      '/workspaces/missing-id/github/prs/42/files/diff?path=src%2Fapp.ts',
    );
    expect(missingWs.status).toBe(400);
    expect(missingWs.body.code).toBe('workspace_mismatch');

    const untrustedRes = await request(app).get(
      '/workspaces/untrusted/github/prs/42/files/diff?path=src%2Fapp.ts',
    );
    expect(untrustedRes.status).toBe(403);
    expect(untrustedRes.body.code).toBe('untrusted_workspace');

    const drainingRes = await request(app).get(
      '/workspaces/draining/github/prs/42/files/diff?path=src%2Fapp.ts',
    );
    expect(drainingRes.status).toBe(503);
    expect(drainingRes.body.code).toBe('workspace_runtime_unavailable');

    expect(resolvePullRequestHead).not.toHaveBeenCalled();

    const secondaryRes = await request(app).get(
      '/workspaces/secondary/github/prs/42/files/diff?path=src%2Fapp.ts&repo=QwenLM%2Fqwen-code',
    );
    expect(secondaryRes.status).toBe(200);
    expect(secondaryRes.body.workspaceCwd).toBe(secondary.workspaceCwd);
    expect(resolvePullRequestHead).toHaveBeenCalledWith(
      secondary.workspaceCwd,
      42,
      expect.objectContaining({
        repo: 'QwenLM/qwen-code',
        env: expect.objectContaining({ CUSTOM_WS: 'secondary' }),
      }),
    );
  });

  it('validates path, headSha, repo, and host allowlist fail-closed', async () => {
    const primary = makeRuntime(tempRoot, 'primary', true, true);
    const { app, resolvePullRequestHead, fetchPullRequestFilesPage } =
      createApp({
        runtimes: [primary],
        isAllowedHost: async (host) => host === 'github.com',
      });

    const missingPath = await request(app).get(
      '/workspaces/primary/github/prs/42/files/diff',
    );
    expect(missingPath.status).toBe(400);
    expect(missingPath.body.code).toBe('invalid_pr_file_path');

    const traversalPath = await request(app).get(
      '/workspaces/primary/github/prs/42/files/diff?path=..%2Fsecret.ts',
    );
    expect(traversalPath.status).toBe(400);
    expect(traversalPath.body.code).toBe('invalid_pr_file_path');

    const badHeadSha = await request(app).get(
      '/workspaces/primary/github/prs/42/files/diff?path=src%2Fapp.ts&headSha=not-hex!',
    );
    expect(badHeadSha.status).toBe(400);
    expect(badHeadSha.body.code).toBe('invalid_pr_head_sha');

    const shortHeadSha = await request(app).get(
      '/workspaces/primary/github/prs/42/files/diff?path=src%2Fapp.ts&headSha=abcdef1',
    );
    expect(shortHeadSha.status).toBe(400);
    expect(shortHeadSha.body.code).toBe('invalid_pr_head_sha');

    const disallowedHost = await request(app).get(
      '/workspaces/primary/github/prs/42/files/diff?path=src%2Fapp.ts&repo=evil.example.com%2Forg%2Frepo',
    );
    expect(disallowedHost.status).toBe(400);
    expect(disallowedHost.body.code).toBe('invalid_pr_reference');

    expect(resolvePullRequestHead).not.toHaveBeenCalled();
    expect(fetchPullRequestFilesPage).not.toHaveBeenCalled();
  });

  it('caches page results across files, serves 404 from complete cache, and invalidates on headSha change or refresh', async () => {
    const primary = makeRuntime(tempRoot, 'primary', true, true);
    let currentHead = HEAD_A;
    const cache = createWorkspacePrFileDiffCache();
    const { app, resolvePullRequestHead, fetchPullRequestFilesPage } =
      createApp({
        runtimes: [primary],
        cache,
        resolvePullRequestHead: async () => okHead({ headSha: currentHead }),
        fetchPullRequestFilesPage: async () =>
          okPage([
            sampleFile({
              patch: `@@ -1 +1 @@\n+${currentHead}`,
              blobUrl: `https://github.com/QwenLM/qwen-code/blob/${currentHead}/src%2Fapp.ts`,
            }),
            sampleFile({
              path: 'src/other.ts',
              patch: `@@ -1 +1 @@\n+other-${currentHead}`,
              blobUrl: `https://github.com/QwenLM/qwen-code/blob/${currentHead}/src%2Fother.ts`,
            }),
          ]),
      });

    const first = await request(app).get(
      `/workspaces/primary/github/prs/42/files/diff?path=src%2Fapp.ts&headSha=${HEAD_A}`,
    );
    expect(first.status).toBe(200);
    expect(first.body.headSha).toBe(HEAD_A);
    expect(first.body.file.patch).toContain(HEAD_A);
    expect(resolvePullRequestHead).toHaveBeenCalledTimes(1);
    expect(fetchPullRequestFilesPage).toHaveBeenCalledTimes(1);

    // Second file in the same PR hits cache with zero extra GitHub calls.
    const second = await request(app).get(
      `/workspaces/primary/github/prs/42/files/diff?path=src%2Fother.ts&headSha=${HEAD_A}`,
    );
    expect(second.status).toBe(200);
    expect(second.body.file.path).toBe('src/other.ts');
    expect(resolvePullRequestHead).toHaveBeenCalledTimes(1);
    expect(fetchPullRequestFilesPage).toHaveBeenCalledTimes(1);

    // Missing file returns 404 directly from complete cache with zero extra calls.
    const missing = await request(app).get(
      `/workspaces/primary/github/prs/42/files/diff?path=src%2Fmissing.ts&headSha=${HEAD_A}`,
    );
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('pr_file_not_found');
    expect(resolvePullRequestHead).toHaveBeenCalledTimes(1);
    expect(fetchPullRequestFilesPage).toHaveBeenCalledTimes(1);

    // Passing a newer headSha invalidates the stale cache entry immediately.
    currentHead = HEAD_B;
    const afterHeadChange = await request(app).get(
      `/workspaces/primary/github/prs/42/files/diff?path=src%2Fapp.ts&headSha=${HEAD_B}`,
    );
    expect(afterHeadChange.status).toBe(200);
    expect(afterHeadChange.body.headSha).toBe(HEAD_B);
    expect(afterHeadChange.body.file.patch).toContain(HEAD_B);
    expect(resolvePullRequestHead).toHaveBeenCalledTimes(2);
    expect(fetchPullRequestFilesPage).toHaveBeenCalledTimes(2);

    // Explicit invalidate forces reload even with same headSha.
    cache.invalidate(primary.workspaceCwd, 42);
    const afterInvalidate = await request(app).get(
      `/workspaces/primary/github/prs/42/files/diff?path=src%2Fapp.ts&headSha=${HEAD_B}`,
    );
    expect(afterInvalidate.status).toBe(200);
    expect(resolvePullRequestHead).toHaveBeenCalledTimes(3);
    expect(fetchPullRequestFilesPage).toHaveBeenCalledTimes(3);

    // Explicit refresh bypasses cache.
    const afterRefresh = await request(app).get(
      `/workspaces/primary/github/prs/42/files/diff?path=src%2Fapp.ts&headSha=${HEAD_B}&refresh=1`,
    );
    expect(afterRefresh.status).toBe(200);
    expect(resolvePullRequestHead).toHaveBeenCalledTimes(4);
    expect(fetchPullRequestFilesPage).toHaveBeenCalledTimes(4);
  });

  it('paginates lazily to page 2 when needed and caches page 2 for subsequent lookups', async () => {
    const primary = makeRuntime(tempRoot, 'primary', true, true);
    const { app, resolvePullRequestHead, fetchPullRequestFilesPage } =
      createApp({
        runtimes: [primary],
        fetchPullRequestFilesPage: async (_url, _cwd, opts) => {
          if (opts.page === 1) {
            return okPage([sampleFile({ path: 'src/p1.ts' })], {
              page: 1,
              hasMore: true,
            });
          }
          return okPage(
            [
              sampleFile({ path: 'src/p2-a.ts' }),
              sampleFile({ path: 'src/p2-b.ts' }),
            ],
            { page: 2, hasMore: false },
          );
        },
      });

    const p1 = await request(app).get(
      '/workspaces/primary/github/prs/42/files/diff?path=src%2Fp1.ts',
    );
    expect(p1.status).toBe(200);
    expect(fetchPullRequestFilesPage).toHaveBeenCalledTimes(1);

    const p2a = await request(app).get(
      '/workspaces/primary/github/prs/42/files/diff?path=src%2Fp2-a.ts',
    );
    expect(p2a.status).toBe(200);
    expect(p2a.body.file.path).toBe('src/p2-a.ts');
    // Reused cached PR URL & headSha from page 1, only fetched page 2.
    expect(resolvePullRequestHead).toHaveBeenCalledTimes(1);
    expect(fetchPullRequestFilesPage).toHaveBeenCalledTimes(2);

    const p2b = await request(app).get(
      '/workspaces/primary/github/prs/42/files/diff?path=src%2Fp2-b.ts',
    );
    expect(p2b.status).toBe(200);
    expect(p2b.body.file.path).toBe('src/p2-b.ts');
    expect(fetchPullRequestFilesPage).toHaveBeenCalledTimes(2);
  });

  it('does not let a stale paginating request skip an invalidated page when a concurrent refresh rebuilds the cache', async () => {
    const primary = makeRuntime(tempRoot, 'primary', true, true);
    let releasePage2!: () => void;
    const page2Gate = new Promise<void>((resolve) => {
      releasePage2 = resolve;
    });
    let page1Calls = 0;
    let page2Calls = 0;
    const fetchPage = vi.fn(async (_url, _cwd, opts) => {
      if (opts.page === 1) {
        page1Calls += 1;
        return okPage([sampleFile({ path: 'src/p1.ts' })], {
          page: 1,
          hasMore: true,
        });
      }
      if (opts.page === 2) {
        page2Calls += 1;
        if (page2Calls === 1) await page2Gate;
        return okPage([sampleFile({ path: 'src/p2.ts' })], {
          page: 2,
          hasMore: true,
        });
      }
      return okPage([sampleFile({ path: 'src/p3.ts' })], {
        page: 3,
        hasMore: false,
      });
    });
    const { app } = createApp({
      runtimes: [primary],
      fetchPullRequestFilesPage: fetchPage,
    });

    // File on page 3: loads page 1, then suspends while fetching page 2.
    const slowP3Promise = request(app)
      .get('/workspaces/primary/github/prs/42/files/diff?path=src%2Fp3.ts')
      .then((res) => res);
    await vi.waitFor(() => expect(page2Calls).toBe(1));

    // Concurrent refresh=1 on a page-1 file invalidates the old page-2 fetch
    // and rebuilds a cache that only contains page 1.
    const refreshed = await request(app).get(
      '/workspaces/primary/github/prs/42/files/diff?path=src%2Fp1.ts&refresh=1',
    );
    expect(refreshed.status).toBe(200);
    expect(page1Calls).toBe(2);

    releasePage2();
    const slowP3 = await slowP3Promise;
    expect(slowP3.status).toBe(200);
    expect(slowP3.body.file.path).toBe('src/p3.ts');

    // The stale page-3 fetch must not mark the page-1-only cache complete:
    // looking up a page-2 file must fetch page 2 instead of returning 404.
    const p2 = await request(app).get(
      '/workspaces/primary/github/prs/42/files/diff?path=src%2Fp2.ts',
    );
    expect(p2.status).toBe(200);
    expect(p2.body.file.path).toBe('src/p2.ts');
  });

  it('maps head_mismatch, rate_limited, and cli_unavailable errors accurately', async () => {
    const primary = makeRuntime(tempRoot, 'primary', true, true);
    const headMismatchApp = createApp({
      runtimes: [primary],
      fetchPullRequestFilesPage: async () =>
        okPage([sampleFile()], { observedBlobHeadSha: HEAD_B }),
    });
    const mismatchRes = await request(headMismatchApp.app).get(
      '/workspaces/primary/github/prs/42/files/diff?path=src%2Fapp.ts',
    );
    expect(mismatchRes.status).toBe(409);
    expect(mismatchRes.body.code).toBe('pr_head_mismatch');

    const rateLimitApp = createApp({
      runtimes: [primary],
      resolvePullRequestHead: async () => ({
        kind: 'error',
        reason: 'rate_limited',
        message: 'API rate limit exceeded',
      }),
    });
    const rateRes = await request(rateLimitApp.app).get(
      '/workspaces/primary/github/prs/42/files/diff?path=src%2Fapp.ts',
    );
    expect(rateRes.status).toBe(503);
    expect(rateRes.body.code).toBe('github_rate_limited');

    const cliUnavailableApp = createApp({
      runtimes: [primary],
      resolvePullRequestHead: async () => ({
        kind: 'error',
        reason: 'cli_unavailable',
        message: 'gh CLI not found',
      }),
    });
    const cliRes = await request(cliUnavailableApp.app).get(
      '/workspaces/primary/github/prs/42/files/diff?path=src%2Fapp.ts',
    );
    expect(cliRes.status).toBe(502);
    expect(cliRes.body.code).toBe('github_cli_unavailable');
  });
});

describe('createWorkspacePrFileDiffCache coalescing, abort, and eviction', () => {
  it('coalesces concurrent file loads onto one fetch and only aborts when all subscribers leave', async () => {
    const cache = createWorkspacePrFileDiffCache();
    let releasePage!: () => void;
    const pageGate = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    let observedSignal: AbortSignal | undefined;
    const resolveHead = vi.fn(async () => okHead());
    const fetchPage = vi.fn(
      async (_url: string, _page: number, signal: AbortSignal) => {
        observedSignal = signal;
        await pageGate;
        return okPage([
          sampleFile({ path: 'a.ts' }),
          sampleFile({ path: 'b.ts' }),
        ]);
      },
    );

    const c1 = new AbortController();
    const c2 = new AbortController();
    const loader = {
      resolveHead,
      isResolvedHostAllowed: async () => true,
      fetchPage,
    };

    const p1 = cache.getOrLoad('/repo', undefined, 42, 'a.ts', loader, {
      signal: c1.signal,
    });
    const p2 = cache.getOrLoad('/repo', undefined, 42, 'b.ts', loader, {
      signal: c2.signal,
    });

    await Promise.resolve();
    await Promise.resolve();

    // First subscriber disconnects; second keeps the shared fetch alive.
    c1.abort();
    const r1 = await p1;
    expect(r1.kind).toBe('error');
    expect(observedSignal?.aborted).toBe(false);

    releasePage();
    const r2 = await p2;
    expect(r2.kind).toBe('ok');
    if (r2.kind === 'ok') expect(r2.file.path).toBe('b.ts');
    expect(resolveHead).toHaveBeenCalledTimes(1);
    expect(fetchPage).toHaveBeenCalledTimes(1);

    // When the sole subscriber aborts, the underlying signal aborts immediately.
    cache.invalidate('/repo', 42);
    let soleSignal: AbortSignal | undefined;
    const c3 = new AbortController();
    const p3 = cache.getOrLoad(
      '/repo',
      undefined,
      42,
      'a.ts',
      {
        resolveHead: async () => okHead(),
        isResolvedHostAllowed: async () => true,
        fetchPage: (_u, _p, signal) => {
          soleSignal = signal;
          return new Promise(() => {});
        },
      },
      { signal: c3.signal },
    );
    await Promise.resolve();
    await Promise.resolve();
    c3.abort();
    await p3;
    expect(soleSignal?.aborted).toBe(true);
  });

  it('prevents an invalidated in-flight fetch from repopulating the cache and enforces LRU byte bounds', async () => {
    const cache = createWorkspacePrFileDiffCache({
      maxEntries: 2,
      maxTotalBytes: 2_000,
      maxPrBytes: 1_500,
    });
    let releaseStale!: () => void;
    const staleGate = new Promise<void>((r) => {
      releaseStale = r;
    });
    let calls = 0;

    const pStale = cache.getOrLoad('/repo', undefined, 1, 'a.ts', {
      resolveHead: async () => okHead({ headSha: HEAD_A }),
      isResolvedHostAllowed: async () => true,
      fetchPage: async () => {
        calls += 1;
        await staleGate;
        return okPage([
          sampleFile({ path: 'a.ts', patch: '@@ -1 +1 @@\n+stale' }),
        ]);
      },
    });

    await Promise.resolve();
    cache.invalidate('/repo', 1);
    releaseStale();
    await pStale;

    const fresh = await cache.getOrLoad('/repo', undefined, 1, 'a.ts', {
      resolveHead: async () => okHead({ headSha: HEAD_B }),
      isResolvedHostAllowed: async () => true,
      fetchPage: async () => {
        calls += 1;
        return okPage([
          sampleFile({
            path: 'a.ts',
            patch: '@@ -1 +1 @@\n+fresh',
            blobUrl: `https://github.com/QwenLM/qwen-code/blob/${HEAD_B}/a.ts`,
          }),
        ]);
      },
    });
    expect(fresh.kind === 'ok' && fresh.file.patch).toContain('+fresh');
    expect(calls).toBe(2);

    // Byte bound eviction: PR #2 and PR #3 (~1100 bytes each) cannot both fit in 2000 bytes.
    const bigPatch = `+${'x'.repeat(900)}`;
    const fetchCounts = new Map<number, number>();
    const loadPr = (pr: number) =>
      cache.getOrLoad('/repo', undefined, pr, 'f.ts', {
        resolveHead: async () => okHead({ number: pr }),
        isResolvedHostAllowed: async () => true,
        fetchPage: async () => {
          fetchCounts.set(pr, (fetchCounts.get(pr) ?? 0) + 1);
          return okPage([sampleFile({ path: 'f.ts', patch: bigPatch })]);
        },
      });
    await loadPr(2);
    await loadPr(3);
    // Loading PR #3 evicted PR #2 under the 2000-byte total ceiling.
    await loadPr(2);
    expect(fetchCounts.get(2)).toBe(2);
  });

  it('invalidates fileDiffCache whenever invalidatePrsCache is called', async () => {
    const primary = makeRuntime(tempRoot, 'primary', true, true);
    const cache = createWorkspacePrFileDiffCache();
    const app = express();
    const { invalidatePrsCache } = registerWorkspaceQualifiedGitHubPrsRoutes(
      app,
      {
        workspaceRegistry: createWorkspaceRegistry([primary]),
        mutate: () => (_req, _res, next) => next(),
        sendBridgeError,
        onInvalidatePrsCache: (cwd, prNumber) => {
          cache.invalidate(cwd, prNumber);
        },
      },
    );
    let fetches = 0;
    const loader = {
      resolveHead: async () => okHead(),
      isResolvedHostAllowed: async () => true,
      fetchPage: async () => {
        fetches += 1;
        return okPage([sampleFile()]);
      },
    };
    await cache.getOrLoad(
      primary.workspaceCwd,
      undefined,
      42,
      'src/app.ts',
      loader,
      { effectiveCwd: path.join(tempRoot, 'linked-wt') },
    );
    await cache.getOrLoad(
      primary.workspaceCwd,
      undefined,
      42,
      'src/app.ts',
      loader,
      { effectiveCwd: path.join(tempRoot, 'linked-wt') },
    );
    expect(fetches).toBe(1);

    invalidatePrsCache(path.join(tempRoot, 'linked-wt'), 42);
    await cache.getOrLoad(
      primary.workspaceCwd,
      undefined,
      42,
      'src/app.ts',
      loader,
      { effectiveCwd: path.join(tempRoot, 'linked-wt') },
    );
    expect(fetches).toBe(2);
  });

  it('prevents a slower pre-refresh fetch from overwriting newer refresh=1 cache contents', async () => {
    const cache = createWorkspacePrFileDiffCache();
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let pageCalls = 0;

    const slowPromise = cache.getOrLoad(
      '/repo',
      undefined,
      42,
      'src/app.ts',
      {
        resolveHead: async () => okHead({ headSha: HEAD_A }),
        isResolvedHostAllowed: async () => true,
        fetchPage: async () => {
          pageCalls += 1;
          await slowGate;
          return okPage([
            sampleFile({ patch: '@@ -1 +1 @@\n+old-before-refresh' }),
          ]);
        },
      },
      { headSha: HEAD_A },
    );

    await Promise.resolve();
    await Promise.resolve();

    // Concurrent refresh=1 on the same headSha finishes first with fresh diff.
    const refreshRes = await cache.getOrLoad(
      '/repo',
      undefined,
      42,
      'src/app.ts',
      {
        resolveHead: async () => okHead({ headSha: HEAD_A }),
        isResolvedHostAllowed: async () => true,
        fetchPage: async () => {
          pageCalls += 1;
          return okPage([
            sampleFile({ patch: '@@ -1 +1 @@\n+new-after-refresh' }),
          ]);
        },
      },
      { headSha: HEAD_A, refresh: true },
    );
    expect(refreshRes.kind === 'ok' && refreshRes.file.patch).toContain(
      '+new-after-refresh',
    );

    // Release the slower pre-refresh request; it must not clobber the fresh cache.
    releaseSlow();
    await slowPromise;

    const thirdRead = await cache.getOrLoad(
      '/repo',
      undefined,
      42,
      'src/app.ts',
      {
        resolveHead: async () => {
          throw new Error('should serve from fresh cache');
        },
        isResolvedHostAllowed: async () => true,
        fetchPage: async () => {
          throw new Error('should serve from fresh cache');
        },
      },
      { headSha: HEAD_A },
    );
    expect(thirdRead.kind === 'ok' && thirdRead.file.patch).toContain(
      '+new-after-refresh',
    );
    expect(pageCalls).toBe(2);
  });

  it('returns 409 pr_head_mismatch immediately when expectedHeadSha lags resolved head without evicting a valid newer cache', async () => {
    const primary = makeRuntime(tempRoot, 'primary', true, true);
    const { app, fetchPullRequestFilesPage } = createApp({
      runtimes: [primary],
      resolvePullRequestHead: async () => okHead({ headSha: HEAD_B }),
      fetchPullRequestFilesPage: async () =>
        okPage([
          sampleFile({
            path: 'src/renamed.ts',
            blobUrl: `https://github.com/QwenLM/qwen-code/blob/${HEAD_B}/src%2Frenamed.ts`,
          }),
        ]),
    });

    // Warm the cache on the current head HEAD_B.
    const warm = await request(app).get(
      `/workspaces/primary/github/prs/42/files/diff?path=src%2Frenamed.ts&headSha=${HEAD_B}`,
    );
    expect(warm.status).toBe(200);
    expect(fetchPullRequestFilesPage).toHaveBeenCalledTimes(1);

    // Stale caller carrying HEAD_A gets 409 immediately without fetching pages or evicting HEAD_B cache.
    const res = await request(app).get(
      `/workspaces/primary/github/prs/42/files/diff?path=src%2Fold-name.ts&headSha=${HEAD_A}`,
    );
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('pr_head_mismatch');
    expect(fetchPullRequestFilesPage).toHaveBeenCalledTimes(1);

    // Fresh caller on HEAD_B still hits cache with zero extra page fetches.
    const stillWarm = await request(app).get(
      `/workspaces/primary/github/prs/42/files/diff?path=src%2Frenamed.ts&headSha=${HEAD_B}`,
    );
    expect(stillWarm.status).toBe(200);
    expect(fetchPullRequestFilesPage).toHaveBeenCalledTimes(1);
  });

  it('re-verifies headSha for removed-only pages and returns 409 pr_head_mismatch if head moved mid-fetch', async () => {
    const primary = makeRuntime(tempRoot, 'primary', true, true);
    let headCall = 0;
    const { app, resolvePullRequestHead } = createApp({
      runtimes: [primary],
      resolvePullRequestHead: async () => {
        headCall += 1;
        return okHead({ headSha: headCall === 1 ? HEAD_A : HEAD_B });
      },
      fetchPullRequestFilesPage: async () =>
        okPage(
          [
            sampleFile({
              path: 'src/deleted.ts',
              status: 'removed',
              additions: 0,
              deletions: 3,
              changes: 3,
              patch: '@@ -1,3 +0,0 @@\n-a\n-b\n-c',
              blobUrl: `https://github.com/QwenLM/qwen-code/blob/${HEAD_A}/src%2Fdeleted.ts`,
            }),
          ],
          { observedBlobHeadSha: null },
        ),
    });

    const res = await request(app).get(
      `/workspaces/primary/github/prs/42/files/diff?path=src%2Fdeleted.ts&headSha=${HEAD_A}`,
    );
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('pr_head_mismatch');
    expect(resolvePullRequestHead).toHaveBeenCalledTimes(2);
  });

  it('enforces maxPrBytes using UTF-8 byte length rather than UTF-16 code units', async () => {
    const cache = createWorkspacePrFileDiffCache({
      maxPrBytes: 1_500,
      maxTotalBytes: 4_000,
    });
    // ~1,005 UTF-16 chars, but 3,015 UTF-8 bytes (> 1,500 byte ceiling).
    const cjkPatch = `+${'汉'.repeat(1_004)}`;
    expect(cjkPatch.length).toBeLessThan(1_500);
    expect(Buffer.byteLength(cjkPatch, 'utf8')).toBeGreaterThan(1_500);

    let fetches = 0;
    const loader = {
      resolveHead: async () => okHead(),
      isResolvedHostAllowed: async () => true,
      fetchPage: async () => {
        fetches += 1;
        return okPage([sampleFile({ patch: cjkPatch })]);
      },
    };
    await cache.getOrLoad('/repo', undefined, 42, 'src/app.ts', loader);
    await cache.getOrLoad('/repo', undefined, 42, 'src/app.ts', loader);
    // Must not have been cached because UTF-8 bytes exceed maxPrBytes.
    expect(fetches).toBe(2);
  });

  it('invalidates fileDiffCache when GET /decision?refresh=1 runs on the same PR with unchanged headSha', async () => {
    const primary = makeRuntime(tempRoot, 'primary', true, true);
    const cache = createWorkspacePrFileDiffCache();
    let patchVersion = 1;
    const app = express();
    const registry = createWorkspaceRegistry([primary]);
    registerWorkspaceGitHubPrDecisionRoutes(app, {
      workspaceRegistry: registry,
      sendBridgeError,
      isAllowedHost: async () => true,
      fetchWorkspaceDecision: async () => ({
        kind: 'ok',
        decision: {
          viewerPermission: 'write',
          viewerLogin: 'alice',
          viewerCanMergeAsAdmin: false,
          number: 42,
          url: PR_URL,
          title: 'PR #42',
          state: 'open',
          isDraft: false,
          author: 'alice',
          headSha: HEAD_A,
          baseRefName: 'main',
          headRefName: 'feat',
          isCrossRepository: false,
          additions: 1,
          deletions: 1,
          changedFiles: 1,
          createdAt: '2026-12-20T00:00:00Z',
          updatedAt: '2026-12-21T00:00:00Z',
          checks: {
            items: [],
            overall: 'passing',
            passingCount: 0,
            failingCount: 0,
            pendingCount: 0,
            skippedCount: 0,
            totalCount: 0,
          },
          reviewDecision: null,
          approvedBy: [],
          approvedByTotal: 0,
          blockingReviews: [],
          unresolvedReviewThreads: 0,
          mergeable: 'mergeable',
          mergeStateStatus: 'clean',
          allowedMergeMethods: ['squash', 'merge'],
          autoMergeAllowed: false,
          autoMergeRequest: null,
          labels: [],
          recentComments: [],
        },
      }),
      onRefresh: (cwd, prNumber) => {
        cache.invalidate(cwd, prNumber);
      },
    });
    registerWorkspaceGitHubPrFileDiffRoutes(app, {
      workspaceRegistry: registry,
      sendBridgeError,
      isAllowedHost: async () => true,
      cache,
      resolvePullRequestHead: async () => okHead({ headSha: HEAD_A }),
      fetchPullRequestFilesPage: async () =>
        okPage([
          sampleFile({
            patch: `@@ -1 +1 @@\n+version-${patchVersion}`,
          }),
        ]),
    });

    const first = await request(app).get(
      `/workspaces/primary/github/prs/42/files/diff?path=src%2Fapp.ts&headSha=${HEAD_A}`,
    );
    expect(first.status).toBe(200);
    expect(first.body.file.patch).toContain('+version-1');

    // Retarget base branch keeps headSha=HEAD_A unchanged but changes diff.
    patchVersion = 2;
    const decRefresh = await request(app).get(
      '/workspaces/primary/github/prs/42/decision?refresh=1',
    );
    expect(decRefresh.status).toBe(200);

    // Even without refresh=1 on the diff route, the cached v1 entry was invalidated.
    const second = await request(app).get(
      `/workspaces/primary/github/prs/42/files/diff?path=src%2Fapp.ts&headSha=${HEAD_A}`,
    );
    expect(second.status).toBe(200);
    expect(second.body.file.patch).toContain('+version-2');
  });
});
