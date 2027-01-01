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
  createWorkspacePrFileDiffCache,
  registerWorkspaceGitHubPrFileDiffRoutes,
  type WorkspaceGitHubPrFileDiffRouteDeps,
} from './workspace-github-pr-file-diff.js';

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

describe('workspace GitHub PR file diff cache and host veto safety', () => {
  it('vetoes the resolved and cached continuation hosts before spawning fetchPage', async () => {
    const primary = makeRuntime(tempRoot, 'primary', true, true);
    const disallowedApp = createApp({
      runtimes: [primary],
      isAllowedHost: async () => false,
      resolvePullRequestHead: async () =>
        okHead({
          url: 'https://ghe.example.com/org/repo/pull/42',
          host: 'ghe.example.com',
        }),
    });
    const disallowed = await request(disallowedApp.app).get(
      '/workspaces/primary/github/prs/42/files/diff?path=src%2Fapp.ts',
    );
    expect(disallowed.status).toBe(400);
    expect(disallowed.body.code).toBe('invalid_pr_reference');
    expect(disallowedApp.resolvePullRequestHead).toHaveBeenCalledTimes(1);
    expect(disallowedApp.fetchPullRequestFilesPage).not.toHaveBeenCalled();

    const allowedHosts = new Set(['github.com', 'ghe.example.com']);
    const continuationApp = createApp({
      runtimes: [primary],
      isAllowedHost: async (host) => allowedHosts.has(host),
      resolvePullRequestHead: async () =>
        okHead({
          url: 'https://ghe.example.com/org/repo/pull/42',
          host: 'ghe.example.com',
        }),
      fetchPullRequestFilesPage: async (_url, _cwd, opts) =>
        opts.page === 1
          ? okPage([sampleFile({ path: 'src/p1.ts' })], {
              page: 1,
              hasMore: true,
            })
          : okPage([sampleFile({ path: 'src/p2.ts' })], {
              page: 2,
              hasMore: false,
            }),
    });
    const page1 = await request(continuationApp.app).get(
      '/workspaces/primary/github/prs/42/files/diff?path=src%2Fp1.ts',
    );
    expect(page1.status).toBe(200);
    expect(continuationApp.fetchPullRequestFilesPage).toHaveBeenCalledTimes(1);

    allowedHosts.delete('ghe.example.com');
    const vetoedPage2 = await request(continuationApp.app).get(
      '/workspaces/primary/github/prs/42/files/diff?path=src%2Fp2.ts',
    );
    expect(vetoedPage2.status).toBe(400);
    expect(vetoedPage2.body.code).toBe('invalid_pr_reference');
    expect(continuationApp.fetchPullRequestFilesPage).toHaveBeenCalledTimes(1);
    expect(continuationApp.resolvePullRequestHead).toHaveBeenCalledTimes(1);

    // The veto drops the cached entry so re-allowing the host resolves fresh.
    allowedHosts.add('ghe.example.com');
    const afterReallow = await request(continuationApp.app).get(
      '/workspaces/primary/github/prs/42/files/diff?path=src%2Fp2.ts',
    );
    expect(afterReallow.status).toBe(200);
    expect(afterReallow.body.file.path).toBe('src/p2.ts');
    expect(continuationApp.resolvePullRequestHead).toHaveBeenCalledTimes(2);
    expect(continuationApp.fetchPullRequestFilesPage).toHaveBeenCalledTimes(3);
  });

  it('re-checks host allowlist before serving cached 404 and cached 200 responses', async () => {
    const primary = makeRuntime(tempRoot, 'primary', true, true);
    const allowedHosts = new Set(['github.com']);
    const { app, resolvePullRequestHead, fetchPullRequestFilesPage } =
      createApp({
        runtimes: [primary],
        isAllowedHost: async (host) => allowedHosts.has(host),
        resolvePullRequestHead: async () => okHead(),
        fetchPullRequestFilesPage: async () =>
          okPage([
            sampleFile({ path: 'src/app.ts' }),
            sampleFile({ path: 'src/other.ts' }),
          ]),
      });

    const warmMissing = await request(app).get(
      '/workspaces/primary/github/prs/42/files/diff?path=src%2Fmissing.ts',
    );
    expect(warmMissing.status).toBe(404);

    allowedHosts.delete('github.com');
    const cachedMissing = await request(app).get(
      '/workspaces/primary/github/prs/42/files/diff?path=src%2Fmissing.ts',
    );
    expect(cachedMissing.status).toBe(400);
    expect(cachedMissing.body.code).toBe('invalid_pr_reference');

    const cachedHit = await request(app).get(
      '/workspaces/primary/github/prs/42/files/diff?path=src%2Fapp.ts',
    );
    expect(cachedHit.status).toBe(400);
    expect(cachedHit.body.code).toBe('invalid_pr_reference');
    expect(resolvePullRequestHead).toHaveBeenCalledTimes(1);
    expect(fetchPullRequestFilesPage).toHaveBeenCalledTimes(1);
  });
  it('expires cached entries after ttlMs and disables caching when ttlMs is 0', async () => {
    let currentNow = 1_000;
    const cache = createWorkspacePrFileDiffCache({
      ttlMs: 60_000,
      now: () => currentNow,
    });
    let resolveCalls = 0;
    let fetchCalls = 0;
    const loader = {
      resolveHead: async () => {
        resolveCalls += 1;
        return okHead();
      },
      isResolvedHostAllowed: async () => true,
      fetchPage: async () => {
        fetchCalls += 1;
        return okPage([sampleFile()]);
      },
    };
    await cache.getOrLoad('/repo', undefined, 42, 'src/app.ts', loader);
    await cache.getOrLoad('/repo', undefined, 42, 'src/app.ts', loader);
    expect(resolveCalls).toBe(1);
    expect(fetchCalls).toBe(1);

    currentNow += 60_000;
    await cache.getOrLoad('/repo', undefined, 42, 'src/app.ts', loader);
    expect(resolveCalls).toBe(2);
    expect(fetchCalls).toBe(2);

    let noCacheNow = 2_000;
    const noCache = createWorkspacePrFileDiffCache({
      ttlMs: 0,
      now: () => noCacheNow,
    });
    let noCacheFetchCalls = 0;
    const noCacheLoader = {
      resolveHead: async () => okHead(),
      isResolvedHostAllowed: async () => true,
      fetchPage: async () => {
        noCacheFetchCalls += 1;
        return okPage([sampleFile()]);
      },
    };
    await noCache.getOrLoad(
      '/repo',
      undefined,
      42,
      'src/app.ts',
      noCacheLoader,
    );
    // Even a backwards clock step must not make ttlMs=0 serve a cached entry.
    noCacheNow = 1_999;
    await noCache.getOrLoad(
      '/repo',
      undefined,
      42,
      'src/app.ts',
      noCacheLoader,
    );
    expect(noCacheFetchCalls).toBe(2);
  });

  it('keeps a newer concurrent head cache when a stale head fetch reports a blob-head conflict', async () => {
    const cache = createWorkspacePrFileDiffCache();
    let releaseStalePage!: () => void;
    const stalePageGate = new Promise<void>((resolve) => {
      releaseStalePage = resolve;
    });
    let stalePageStarted = false;
    const stalePromise = cache.getOrLoad(
      '/repo',
      undefined,
      42,
      'src/app.ts',
      {
        resolveHead: async () => okHead({ headSha: HEAD_A }),
        isResolvedHostAllowed: async () => true,
        fetchPage: async () => {
          stalePageStarted = true;
          await stalePageGate;
          return okPage(
            [
              sampleFile({
                blobUrl: `https://github.com/QwenLM/qwen-code/blob/${HEAD_B}/src%2Fapp.ts`,
                patch: '@@ -1 +1 @@\n+stale',
              }),
            ],
            { observedBlobHeadSha: HEAD_B },
          );
        },
      },
      { headSha: HEAD_A },
    );
    await vi.waitFor(() => expect(stalePageStarted).toBe(true));

    const fresh = await cache.getOrLoad(
      '/repo',
      undefined,
      42,
      'src/app.ts',
      {
        resolveHead: async () => okHead({ headSha: HEAD_B }),
        isResolvedHostAllowed: async () => true,
        fetchPage: async () =>
          okPage(
            [
              sampleFile({
                blobUrl: `https://github.com/QwenLM/qwen-code/blob/${HEAD_B}/src%2Fapp.ts`,
                patch: '@@ -1 +1 @@\n+fresh',
              }),
            ],
            { observedBlobHeadSha: HEAD_B },
          ),
      },
      { headSha: HEAD_B },
    );
    expect(fresh.kind).toBe('ok');

    releaseStalePage();
    const stale = await stalePromise;
    expect(stale).toMatchObject({ kind: 'error', reason: 'head_mismatch' });

    const cachedFresh = await cache.getOrLoad(
      '/repo',
      undefined,
      42,
      'src/app.ts',
      {
        resolveHead: async () => {
          throw new Error('should serve fresh cache');
        },
        isResolvedHostAllowed: async () => true,
        fetchPage: async () => {
          throw new Error('should serve fresh cache');
        },
      },
      { headSha: HEAD_B },
    );
    expect(cachedFresh.kind).toBe('ok');
    if (cachedFresh.kind === 'ok') {
      expect(cachedFresh.file.patch).toContain('+fresh');
    }
  });

  it('keeps a newer concurrent head cache when a removed-only confirm finds head moved', async () => {
    const cache = createWorkspacePrFileDiffCache();
    let releaseStalePage!: () => void;
    const stalePageGate = new Promise<void>((resolve) => {
      releaseStalePage = resolve;
    });
    let stalePageStarted = false;
    let staleHeadCalls = 0;
    const stalePromise = cache.getOrLoad(
      '/repo',
      undefined,
      42,
      'src/deleted.ts',
      {
        resolveHead: async () => {
          staleHeadCalls += 1;
          return okHead({
            headSha: staleHeadCalls === 1 ? HEAD_A : HEAD_B,
          });
        },
        isResolvedHostAllowed: async () => true,
        fetchPage: async () => {
          stalePageStarted = true;
          await stalePageGate;
          return okPage(
            [
              sampleFile({
                path: 'src/deleted.ts',
                status: 'removed',
                additions: 0,
                deletions: 1,
                changes: 1,
                patch: '@@ -1 +0,0 @@\n-x',
                blobUrl: `https://github.com/QwenLM/qwen-code/blob/${HEAD_A}/src%2Fdeleted.ts`,
              }),
            ],
            { observedBlobHeadSha: null },
          );
        },
      },
      { headSha: HEAD_A },
    );
    await vi.waitFor(() => expect(stalePageStarted).toBe(true));

    const fresh = await cache.getOrLoad(
      '/repo',
      undefined,
      42,
      'src/app.ts',
      {
        resolveHead: async () => okHead({ headSha: HEAD_B }),
        isResolvedHostAllowed: async () => true,
        fetchPage: async () =>
          okPage(
            [
              sampleFile({
                blobUrl: `https://github.com/QwenLM/qwen-code/blob/${HEAD_B}/src%2Fapp.ts`,
                patch: '@@ -1 +1 @@\n+fresh-deleted',
              }),
            ],
            { observedBlobHeadSha: HEAD_B },
          ),
      },
      { headSha: HEAD_B },
    );
    expect(fresh.kind).toBe('ok');

    releaseStalePage();
    const stale = await stalePromise;
    expect(stale).toMatchObject({ kind: 'error', reason: 'head_mismatch' });
    expect(staleHeadCalls).toBe(2);

    const cachedFresh = await cache.getOrLoad(
      '/repo',
      undefined,
      42,
      'src/app.ts',
      {
        resolveHead: async () => {
          throw new Error('should serve fresh cache');
        },
        isResolvedHostAllowed: async () => true,
        fetchPage: async () => {
          throw new Error('should serve fresh cache');
        },
      },
      { headSha: HEAD_B },
    );
    expect(cachedFresh.kind).toBe('ok');
    if (cachedFresh.kind === 'ok') {
      expect(cachedFresh.file.patch).toContain('+fresh-deleted');
    }
  });
});
