/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BridgeWorkspaceGenerationStreamEvent } from '@qwen-code/acp-bridge/bridgeTypes';
import type {
  FetchGitHubPrReviewGuideFilesResult,
  FetchWorkspaceGitHubPrReviewGuideMetaResult,
  WorkspaceGitHubPrReviewGuideMeta,
} from '@qwen-code/qwen-code-core/utils/github-pr-review-guide-fetch.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import * as routeRuntime from '../workspace-route-runtime.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  WORKSPACE_GITHUB_PR_REVIEW_GUIDE_CAPABILITY,
  registerWorkspaceGitHubPrReviewGuideRoutes,
  type WorkspaceGitHubPrReviewGuideRouteDeps,
} from './workspace-github-pr-review-guide.js';
import {
  readCachedPrReviewGuide,
  reviewGuideCacheFileName,
  reviewGuideStoreDir,
} from './workspace-github-pr-review-guide-store.js';

vi.mock('../workspace-route-runtime.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../workspace-route-runtime.js')>();
  return {
    ...actual,
    resolveSessionManagedGitCwdForRoute: vi.fn(
      actual.resolveSessionManagedGitCwdForRoute,
    ),
  };
});

vi.mock(
  './workspace-github-pr-review-guide-store.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('./workspace-github-pr-review-guide-store.js')
      >();
    return {
      ...actual,
      readCachedPrReviewGuide: vi.fn(actual.readCachedPrReviewGuide),
    };
  },
);

const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/42';
const HEAD_SHA_1 = 'a'.repeat(40);
const HEAD_SHA_2 = '2'.repeat(40);
const BASE_SHA = '0'.repeat(40);

function makeMeta(
  overrides: Partial<WorkspaceGitHubPrReviewGuideMeta> = {},
): FetchWorkspaceGitHubPrReviewGuideMetaResult {
  return {
    kind: 'ok',
    meta: {
      url: PR_URL,
      host: 'github.com',
      owner: 'QwenLM',
      repo: 'qwen-code',
      repoSlug: 'QwenLM/qwen-code',
      number: 42,
      title: 'feat: add PR review guide',
      body: 'Structured AI guide for PR review.',
      author: 'octocat',
      baseRefName: 'main',
      headRefName: 'feat/pr-review-guide',
      headSha: HEAD_SHA_1,
      baseSha: BASE_SHA,
      changedFiles: 3,
      ...overrides,
    },
  };
}

function makeFiles(): FetchGitHubPrReviewGuideFilesResult {
  return {
    kind: 'ok',
    filesTruncated: false,
    files: [
      {
        path: 'packages/core/src/utils/guide.ts',
        status: 'added',
        additions: 120,
        deletions: 0,
        patch: '@@ -0,0 +1,2 @@\n+export const x = 1;',
      },
      {
        path: 'packages/cli/src/serve/route.ts',
        status: 'modified',
        additions: 40,
        deletions: 5,
        patch: '@@ -1,2 +1,3 @@\n+registerRoute();',
      },
      {
        path: 'pnpm-lock.yaml',
        status: 'modified',
        additions: 200,
        deletions: 180,
      },
    ],
  };
}

const VALID_MODEL_JSON = JSON.stringify({
  summary: 'Introduces the review guide schema and daemon route.',
  stops: [
    {
      id: 'core-schema',
      title: 'Core guide schema',
      summary: 'Defines normalized guide types.',
      files: [
        {
          path: 'packages/core/src/utils/guide.ts',
          note: 'Core types and normalizer',
        },
      ],
      changes: ['Add normalized schema'],
      lookClosely: {
        kind: 'contract',
        note: 'Confirm 100% file coverage fallback.',
      },
      questions: ['Should hidden files be noted?'],
    },
  ],
  mechanicalFiles: [],
});

function makeGenerateStream(
  payload = VALID_MODEL_JSON,
  delayMs = 0,
): (
  prompt: string,
  signal: AbortSignal,
) => AsyncIterable<BridgeWorkspaceGenerationStreamEvent> {
  return async function* (_prompt, signal) {
    if (delayMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delayMs);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
    if (signal.aborted) return;
    yield {
      type: 'started',
      requestId: 'req-1',
      model: 'qwen3-coder',
      modelSource: 'fast',
    };
    yield {
      type: 'delta',
      requestId: 'req-1',
      seq: 0,
      text: payload,
    };
    yield {
      type: 'done',
      requestId: 'req-1',
      model: 'qwen3-coder',
      modelSource: 'fast',
    };
  };
}

function makeRuntime(
  root: string,
  name: string,
  opts: {
    primary: boolean;
    trusted: boolean;
    closed?: boolean;
    generateWorkspaceContent?: AcpSessionBridge['generateWorkspaceContent'];
  },
): WorkspaceRuntime {
  const workspaceCwd = path.join(root, name, 'repo');
  const sessionRuntimeBaseDir = path.join(root, name, 'runtime');
  fs.mkdirSync(workspaceCwd, { recursive: true });
  fs.mkdirSync(sessionRuntimeBaseDir, { recursive: true });
  const generationGuard = createWorkspaceGenerationGuard();
  if (opts.closed) generationGuard.close();
  return {
    workspaceId: name,
    workspaceCwd,
    sessionRuntimeBaseDir,
    primary: opts.primary,
    trusted: opts.trusted,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: { PATH: process.env['PATH'], CUSTOM_WS: name },
    },
    bridge: {
      markSessionCatalogChanged: vi.fn(),
      ...(opts.generateWorkspaceContent !== undefined
        ? { generateWorkspaceContent: opts.generateWorkspaceContent }
        : {}),
    } as unknown as AcpSessionBridge,
    generationGuard,
  } as unknown as WorkspaceRuntime;
}

function createApp(
  opts: Partial<WorkspaceGitHubPrReviewGuideRouteDeps> & {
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
  const fetchMeta = vi.fn(opts.fetchMeta ?? (async () => makeMeta()));
  const fetchFiles = vi.fn(opts.fetchFiles ?? (async () => makeFiles()));
  const isAllowedHost = vi.fn(opts.isAllowedHost ?? (async () => true));
  const workspaceRegistry = createWorkspaceRegistry(opts.runtimes);

  registerWorkspaceGitHubPrReviewGuideRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
    mutate,
    fetchMeta,
    fetchFiles,
    isAllowedHost,
    now: opts.now ?? (() => Date.parse('2026-12-22T12:00:00.000Z')),
  });

  return { app, fetchMeta, fetchFiles, isAllowedHost, mutateCalls };
}

describe('workspace-github-pr-review-guide routes', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-pr-guide-route-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('exports the expected capability constant and mounts non-strict mutate on POST', () => {
    expect(WORKSPACE_GITHUB_PR_REVIEW_GUIDE_CAPABILITY).toBe(
      'workspace_github_pr_review_guide',
    );
    const primary = makeRuntime(root, 'ws-primary', {
      primary: true,
      trusted: true,
      generateWorkspaceContent: vi.fn(makeGenerateStream()),
    });
    const { mutateCalls } = createApp({ runtimes: [primary] });
    expect(mutateCalls).toEqual([undefined]);
  });

  it('returns empty on GET without calling model, generates on POST, persists cache, and detects headSha staleness', async () => {
    const generateFn = vi.fn(makeGenerateStream());
    const primary = makeRuntime(root, 'ws-primary', {
      primary: true,
      trusted: true,
      generateWorkspaceContent: generateFn,
    });
    let currentSha = HEAD_SHA_1;
    const { app, fetchMeta, fetchFiles } = createApp({
      runtimes: [primary],
      fetchMeta: async () => makeMeta({ headSha: currentSha }),
    });

    const resolver = vi.mocked(
      routeRuntime.resolveSessionManagedGitCwdForRoute,
    );
    resolver.mockClear();
    // 1. Initial GET with repo + headSha uses disk fast path (zero gh calls, zero model calls).
    const emptyRes = await request(app).get(
      `/workspaces/${primary.workspaceId}/github/prs/42/review-guide?repo=QwenLM/qwen-code&headSha=${HEAD_SHA_1}`,
    );
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body).toMatchObject({
      v: 1,
      workspaceCwd: primary.workspaceCwd,
      status: 'empty',
      stale: false,
      cached: false,
      inFlight: false,
      currentHeadSha: HEAD_SHA_1,
      guide: null,
    });
    expect(fetchMeta).not.toHaveBeenCalled();
    expect(generateFn).not.toHaveBeenCalled();

    // 2. POST generates guide, normalizes with 100% file coverage fallback, and persists 0700/0600 files.
    const postRes = await request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({});
    expect(postRes.status).toBe(200);
    expect(postRes.body).toMatchObject({
      v: 1,
      status: 'ready',
      stale: false,
      cached: false,
      currentHeadSha: HEAD_SHA_1,
    });
    // Fallback stop covers omitted `packages/cli/src/serve/route.ts` and lockfile goes to mechanicalFiles.
    expect(postRes.body.guide.stops).toHaveLength(2);
    expect(postRes.body.guide.stops[1].files[0].path).toBe(
      'packages/cli/src/serve/route.ts',
    );
    expect(postRes.body.guide.mechanicalFiles[0].path).toBe('pnpm-lock.yaml');
    expect(generateFn).toHaveBeenCalledTimes(1);
    expect(fetchFiles).toHaveBeenCalledTimes(1);
    expect(resolver).toHaveBeenCalledTimes(2);
    for (const call of resolver.mock.calls) {
      expect(call[5]).toEqual({ materialize: false });
    }

    const storeDir = reviewGuideStoreDir(primary.sessionRuntimeBaseDir);
    const cacheFile = path.join(
      storeDir,
      reviewGuideCacheFileName({
        workspaceId: primary.workspaceId,
        host: 'github.com',
        repo: 'QwenLM/qwen-code',
        prNumber: 42,
      }),
    );
    expect(fs.existsSync(cacheFile)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(storeDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(cacheFile).mode & 0o777).toBe(0o600);
    }

    // 3. Subsequent GET hits exact headSha cache with zero model calls.
    const hitRes = await request(app).get(
      `/workspaces/${primary.workspaceId}/github/prs/42/review-guide?repo=QwenLM/qwen-code&headSha=${HEAD_SHA_1}`,
    );
    expect(hitRes.status).toBe(200);
    expect(hitRes.body).toMatchObject({
      status: 'ready',
      stale: false,
      cached: true,
      currentHeadSha: HEAD_SHA_1,
    });
    const uppercaseHitRes = await request(app).get(
      `/workspaces/${primary.workspaceId}/github/prs/42/review-guide?repo=QwenLM/qwen-code&headSha=${HEAD_SHA_1.toUpperCase()}`,
    );
    expect(uppercaseHitRes.status).toBe(200);
    expect(uppercaseHitRes.body).toMatchObject({
      status: 'ready',
      stale: false,
      cached: true,
      currentHeadSha: HEAD_SHA_1,
    });
    expect(generateFn).toHaveBeenCalledTimes(1);

    // 4. Subsequent non-force POST on same headSha reuses disk cache (zero model or files calls).
    const cachedPostRes = await request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({});
    expect(cachedPostRes.status).toBe(200);
    expect(cachedPostRes.body).toMatchObject({
      status: 'ready',
      stale: false,
      cached: true,
      currentHeadSha: HEAD_SHA_1,
    });
    expect(generateFn).toHaveBeenCalledTimes(1);
    expect(fetchFiles).toHaveBeenCalledTimes(1);

    // 5. New commit pushed (headSha changes): GET marks stale while returning previous guide.
    currentSha = HEAD_SHA_2;
    const staleRes = await request(app).get(
      `/workspaces/${primary.workspaceId}/github/prs/42/review-guide?repo=QwenLM/qwen-code&headSha=${HEAD_SHA_2}`,
    );
    expect(staleRes.status).toBe(200);
    expect(staleRes.body).toMatchObject({
      status: 'stale',
      stale: true,
      cached: true,
      currentHeadSha: HEAD_SHA_2,
    });
    expect(staleRes.body.guide.headSha).toBe(HEAD_SHA_1);

    // 6. POST regenerates for HEAD_SHA_2 and updates cache.
    const regenRes = await request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({});
    expect(regenRes.status).toBe(200);
    expect(regenRes.body).toMatchObject({
      status: 'ready',
      stale: false,
      cached: false,
      currentHeadSha: HEAD_SHA_2,
    });
    expect(regenRes.body.guide.headSha).toBe(HEAD_SHA_2);
    expect(generateFn).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent POST requests for the same (workspace, host, repo, prNumber, headSha) via single-flight dedup', async () => {
    let capturedSignal: AbortSignal | undefined;
    let releaseGeneration!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGeneration = resolve;
    });
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const generateFn = vi.fn(async function* (
      _prompt: string,
      signal: AbortSignal,
    ): AsyncIterable<BridgeWorkspaceGenerationStreamEvent> {
      capturedSignal = signal;
      markStarted();
      await gate;
      if (signal.aborted) return;
      yield {
        type: 'delta',
        requestId: 'req-sf',
        seq: 0,
        text: VALID_MODEL_JSON,
      };
      yield {
        type: 'done',
        requestId: 'req-sf',
        model: 'qwen3-coder',
        modelSource: 'fast',
      };
    });

    const primary = makeRuntime(root, 'ws-primary', {
      primary: true,
      trusted: true,
      generateWorkspaceContent: generateFn,
    });
    const { app, fetchFiles } = createApp({ runtimes: [primary] });

    // Supertest requests are lazy until `.then(...)` is invoked; kick off all
    // three concurrently before awaiting the started barrier.
    const req1Test = request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({});
    const req1 = req1Test.then(
      (res) => res,
      () => undefined,
    );
    const req2 = request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({})
      .then((res) => res);
    const req3 = request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({})
      .then((res) => res);

    await started;

    // Aborting one of three subscribers must not cancel the shared generation.
    req1Test.abort();
    await req1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(capturedSignal?.aborted).toBe(false);

    // A concurrent GET sees `inFlight: true`.
    const statusDuringFlight = await request(app).get(
      `/workspaces/${primary.workspaceId}/github/prs/42/review-guide?repo=QwenLM/qwen-code&headSha=${HEAD_SHA_1}`,
    );
    expect(statusDuringFlight.status).toBe(200);
    expect(statusDuringFlight.body.inFlight).toBe(true);

    releaseGeneration();
    const [r2, r3] = await Promise.all([req2, req3]);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);
    expect(r2.body.guide).toEqual(r3.body.guide);
    expect(r2.body.guide?.headSha).toBe(HEAD_SHA_1);
    expect(generateFn).toHaveBeenCalledTimes(1);
    expect(fetchFiles).toHaveBeenCalledTimes(1);
  });

  it('enforces workspace trust, runtime isolation without primary fallback, closed generation, and host allowlist', async () => {
    const primaryGen = vi.fn(makeGenerateStream());
    const secondaryGen = vi.fn(makeGenerateStream());
    const primary = makeRuntime(root, 'ws-primary', {
      primary: true,
      trusted: true,
      generateWorkspaceContent: primaryGen,
    });
    const untrusted = makeRuntime(root, 'ws-untrusted', {
      primary: false,
      trusted: false,
      generateWorkspaceContent: secondaryGen,
    });
    const closed = makeRuntime(root, 'ws-closed', {
      primary: false,
      trusted: true,
      closed: true,
      generateWorkspaceContent: secondaryGen,
    });
    const noGen = makeRuntime(root, 'ws-nogen', {
      primary: false,
      trusted: true,
    });

    const { app, fetchMeta } = createApp({
      runtimes: [primary, untrusted, closed, noGen],
      isAllowedHost: async (host) => host === 'github.com',
    });

    // Unknown workspace must fail closed and never fall back to primary.
    const unknownRes = await request(app).get(
      `/workspaces/${encodeURIComponent('/does/not/exist')}/github/prs/42/review-guide`,
    );
    expect(unknownRes.status).toBe(400);
    expect(unknownRes.body.code).toBe('workspace_mismatch');
    expect(primaryGen).not.toHaveBeenCalled();

    // Untrusted workspace is rejected on both GET and POST.
    const untrustedGet = await request(app).get(
      `/workspaces/${untrusted.workspaceId}/github/prs/42/review-guide`,
    );
    expect(untrustedGet.status).toBe(403);
    const untrustedPost = await request(app)
      .post(`/workspaces/${untrusted.workspaceId}/github/prs/42/review-guide`)
      .send({});
    expect(untrustedPost.status).toBe(403);
    expect(primaryGen).not.toHaveBeenCalled();
    expect(secondaryGen).not.toHaveBeenCalled();

    // Closed workspace generation guard returns 503.
    const closedRes = await request(app).get(
      `/workspaces/${closed.workspaceId}/github/prs/42/review-guide`,
    );
    expect(closedRes.status).toBe(503);

    // Bridge without generateWorkspaceContent returns 501 on POST.
    const noGenRes = await request(app)
      .post(`/workspaces/${noGen.workspaceId}/github/prs/42/review-guide`)
      .send({});
    expect(noGenRes.status).toBe(501);
    expect(noGenRes.body.code).toBe('workspace_pr_review_guide_unavailable');

    // Cross-workspace cwd query is rejected.
    const crossCwdRes = await request(app).get(
      `/workspaces/${primary.workspaceId}/github/prs/42/review-guide?cwd=${encodeURIComponent(untrusted.workspaceCwd)}`,
    );
    expect(crossCwdRes.status).toBe(400);

    // Disallowed enterprise host is rejected before spawning gh.
    const badHostRes = await request(app).get(
      `/workspaces/${primary.workspaceId}/github/prs/42/review-guide?repo=evil.example.com/org/repo`,
    );
    expect(badHostRes.status).toBe(400);
    expect(fetchMeta).not.toHaveBeenCalled();

    // Unknown body fields on POST are rejected.
    const unknownFieldRes = await request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({ force: true, extra: 1 });
    expect(unknownFieldRes.status).toBe(400);
  });

  it('returns 502 on malformed model output without caching it and allows clean retry', async () => {
    let callCount = 0;
    const generateFn = vi.fn(async function* (
      _prompt: string,
      _signal: AbortSignal,
    ): AsyncIterable<BridgeWorkspaceGenerationStreamEvent> {
      callCount += 1;
      yield {
        type: 'delta',
        requestId: `req-${callCount}`,
        seq: 0,
        text: callCount === 1 ? 'totally not json' : VALID_MODEL_JSON,
      };
      yield {
        type: 'done',
        requestId: `req-${callCount}`,
        model: 'qwen3-coder',
        modelSource: 'fast',
      };
    });

    const primary = makeRuntime(root, 'ws-primary', {
      primary: true,
      trusted: true,
      generateWorkspaceContent: generateFn,
    });
    const { app } = createApp({ runtimes: [primary] });

    const first = await request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({});
    expect(first.status).toBe(502);
    expect(first.body.code).toBe('review_guide_malformed');

    // Disk cache must remain empty after failure.
    const afterFail = await request(app).get(
      `/workspaces/${primary.workspaceId}/github/prs/42/review-guide?repo=QwenLM/qwen-code&headSha=${HEAD_SHA_1}`,
    );
    expect(afterFail.status).toBe(200);
    expect(afterFail.body.status).toBe('empty');

    // Retry succeeds cleanly.
    const second = await request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({});
    expect(second.status).toBe(200);
    expect(second.body.status).toBe('ready');
    expect(generateFn).toHaveBeenCalledTimes(2);
  });

  it('rejects generation when the returned PR URL does not match resolved metadata', async () => {
    const generateFn = vi.fn();
    const primary = makeRuntime(root, 'ws-primary', {
      primary: true,
      trusted: true,
      generateWorkspaceContent: generateFn,
    });
    const { app, fetchFiles } = createApp({
      runtimes: [primary],
      fetchMeta: async () =>
        makeMeta({ url: 'https://evil.example.com/QwenLM/qwen-code/pull/42' }),
    });

    const res = await request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({});
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body.error).toContain('does not match PR metadata');
    expect(fetchFiles).not.toHaveBeenCalled();
    expect(generateFn).not.toHaveBeenCalled();
  });

  it('regenerates even when the same headSha is cached when force is true', async () => {
    const generateFn = vi.fn(makeGenerateStream());
    const primary = makeRuntime(root, 'ws-primary', {
      primary: true,
      trusted: true,
      generateWorkspaceContent: generateFn,
    });
    const { app } = createApp({ runtimes: [primary] });

    const first = await request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({});
    expect(first.status).toBe(200);
    expect(first.body.cached).toBe(false);
    expect(generateFn).toHaveBeenCalledTimes(1);

    const cached = await request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({});
    expect(cached.status).toBe(200);
    expect(cached.body.cached).toBe(true);
    expect(generateFn).toHaveBeenCalledTimes(1);

    const forced = await request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({ force: true });
    expect(forced.status).toBe(200);
    expect(forced.body.cached).toBe(false);
    expect(forced.body.guide?.headSha).toBe(HEAD_SHA_1);
    expect(generateFn).toHaveBeenCalledTimes(2);
  });

  it('aborts the upstream generation when the last subscriber disconnects and allows a fresh retry', async () => {
    let capturedSignal: AbortSignal | undefined;
    let callCount = 0;
    let startedResolve!: () => void;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    const generateFn = vi.fn(async function* (
      _prompt: string,
      signal: AbortSignal,
    ): AsyncIterable<BridgeWorkspaceGenerationStreamEvent> {
      callCount += 1;
      if (callCount === 1) {
        capturedSignal = signal;
        startedResolve();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 5000);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        return;
      }
      yield {
        type: 'delta',
        requestId: `req-${callCount}`,
        seq: 0,
        text: VALID_MODEL_JSON,
      };
      yield {
        type: 'done',
        requestId: `req-${callCount}`,
        model: 'qwen3-coder',
        modelSource: 'fast',
      };
    });
    const primary = makeRuntime(root, 'ws-primary', {
      primary: true,
      trusted: true,
      generateWorkspaceContent: generateFn,
    });
    const { app } = createApp({ runtimes: [primary] });
    const server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const { port } = server.address() as AddressInfo;
      const controller = new AbortController();
      const pending = fetch(
        `http://127.0.0.1:${port}/workspaces/${primary.workspaceId}/github/prs/42/review-guide`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
          signal: controller.signal,
        },
      ).catch(() => undefined);

      await started;
      expect(capturedSignal?.aborted).toBe(false);
      controller.abort();
      await pending;

      await vi.waitFor(() => expect(capturedSignal?.aborted).toBe(true));

      const during = await request(app).get(
        `/workspaces/${primary.workspaceId}/github/prs/42/review-guide?repo=QwenLM/qwen-code&headSha=${HEAD_SHA_1}`,
      );
      expect(during.body.status).toBe('empty');
      expect(during.body.inFlight).toBe(false);

      const retry = await request(app)
        .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
        .send({});
      expect(retry.status).toBe(200);
      expect(retry.body.status).toBe('ready');
      expect(retry.body.guide?.headSha).toBe(HEAD_SHA_1);
      expect(callCount).toBe(2);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('does not call the model when workspace generation closes while fetching files', async () => {
    const generateFn = vi.fn(makeGenerateStream());
    const primary = makeRuntime(root, 'ws-primary', {
      primary: true,
      trusted: true,
      generateWorkspaceContent: generateFn,
    });
    const { app } = createApp({
      runtimes: [primary],
      fetchFiles: async () => {
        primary.generationGuard!.close();
        // Match the observed blob commit so the post-fetch generationGuard
        // re-check is reached before any blob-less head confirm block.
        return { ...makeFiles(), observedHeadSha: HEAD_SHA_1 };
      },
    });

    const res = await request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({});
    expect(res.status).toBe(503);
    expect(generateFn).not.toHaveBeenCalled();
  });

  it('stops generation before the model when file rows report inconsistent blob commits', async () => {
    const generateFn = vi.fn(makeGenerateStream());
    const primary = makeRuntime(root, 'ws-primary', {
      primary: true,
      trusted: true,
      generateWorkspaceContent: generateFn,
    });
    const fetchMeta = vi.fn(async () => makeMeta());
    const { app } = createApp({
      runtimes: [primary],
      fetchMeta,
      fetchFiles: async () => ({
        ...makeFiles(),
        hasInconsistentHeadSha: true,
      }),
    });

    const res = await request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('review_guide_head_mismatch');
    expect(fetchMeta).toHaveBeenCalledTimes(1);
    expect(generateFn).not.toHaveBeenCalled();
  });

  it('rechecks the PR head when any fetched page could not confirm its commit', async () => {
    const generateFn = vi.fn(makeGenerateStream());
    const primary = makeRuntime(root, 'ws-primary', {
      primary: true,
      trusted: true,
      generateWorkspaceContent: generateFn,
    });
    let metaCalls = 0;
    const { app } = createApp({
      runtimes: [primary],
      fetchMeta: async () => {
        metaCalls += 1;
        return makeMeta({
          headSha: metaCalls === 1 ? HEAD_SHA_1 : HEAD_SHA_2,
        });
      },
      fetchFiles: async () => ({
        ...makeFiles(),
        observedHeadSha: HEAD_SHA_1,
        hasUnconfirmedHeadPages: true,
      }),
    });

    const res = await request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('review_guide_head_mismatch');
    expect(metaCalls).toBe(2);
    expect(generateFn).not.toHaveBeenCalled();
  });

  it('stops generation before the model when files carry a different blob commit than metadata', async () => {
    const generateFn = vi.fn(makeGenerateStream());
    const primary = makeRuntime(root, 'ws-primary', {
      primary: true,
      trusted: true,
      generateWorkspaceContent: generateFn,
    });
    const fetchMeta = vi.fn(async () => makeMeta());
    const { app } = createApp({
      runtimes: [primary],
      fetchMeta,
      fetchFiles: async () => ({
        ...makeFiles(),
        observedHeadSha: HEAD_SHA_2,
      }),
    });

    const res = await request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('review_guide_head_mismatch');
    expect(fetchMeta).toHaveBeenCalledTimes(1);
    expect(generateFn).not.toHaveBeenCalled();

    const cached = await request(app).get(
      `/workspaces/${primary.workspaceId}/github/prs/42/review-guide?repo=QwenLM/qwen-code&headSha=${HEAD_SHA_1}`,
    );
    expect(cached.body.status).toBe('empty');
  });

  it('rechecks the PR head when files omit blob commit metadata and stops on mismatch', async () => {
    const generateFn = vi.fn(makeGenerateStream());
    const primary = makeRuntime(root, 'ws-primary', {
      primary: true,
      trusted: true,
      generateWorkspaceContent: generateFn,
    });
    let metaCalls = 0;
    const { app } = createApp({
      runtimes: [primary],
      fetchMeta: async () => {
        metaCalls += 1;
        return makeMeta({
          headSha: metaCalls === 1 ? HEAD_SHA_1 : HEAD_SHA_2,
        });
      },
    });

    const res = await request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('review_guide_head_mismatch');
    expect(metaCalls).toBe(2);
    expect(generateFn).not.toHaveBeenCalled();
  });

  it('skips the extra head recheck when files carry a matching blob commit', async () => {
    const generateFn = vi.fn(makeGenerateStream());
    const primary = makeRuntime(root, 'ws-primary', {
      primary: true,
      trusted: true,
      generateWorkspaceContent: generateFn,
    });
    const { app, fetchMeta } = createApp({
      runtimes: [primary],
      fetchFiles: async () => ({
        ...makeFiles(),
        observedHeadSha: HEAD_SHA_1,
      }),
    });

    const res = await request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({});
    expect(res.status).toBe(200);
    expect(fetchMeta).toHaveBeenCalledTimes(1);
    expect(generateFn).toHaveBeenCalledTimes(1);
  });

  it('fails POST with 503 when workspace generation closes during the cached-guide read', async () => {
    const generateFn = vi.fn(makeGenerateStream());
    const primary = makeRuntime(root, 'ws-primary', {
      primary: true,
      trusted: true,
      generateWorkspaceContent: generateFn,
    });
    const { app } = createApp({ runtimes: [primary] });
    const cachedGuide = {
      headSha: HEAD_SHA_1,
      generatedAt: '2026-12-22T12:00:00.000Z',
      summary: 'Cached guide',
      stops: [],
      mechanicalFiles: [],
      totalFiles: 0,
    };
    vi.mocked(readCachedPrReviewGuide).mockImplementationOnce(async () => {
      primary.generationGuard!.close();
      return { status: 'ready', stale: false, guide: cachedGuide };
    });

    const res = await request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({});
    expect(res.status).toBe(503);
    expect(generateFn).not.toHaveBeenCalled();
  });

  it('normalizes uppercase metadata headSha so explicit queries and meta reads agree', async () => {
    const upperSha = HEAD_SHA_1.toUpperCase();
    const generateFn = vi.fn(makeGenerateStream());
    const primary = makeRuntime(root, 'ws-primary', {
      primary: true,
      trusted: true,
      generateWorkspaceContent: generateFn,
    });
    const { app, fetchMeta } = createApp({
      runtimes: [primary],
      fetchMeta: async () => makeMeta({ headSha: upperSha }),
    });

    const post = await request(app)
      .post(`/workspaces/${primary.workspaceId}/github/prs/42/review-guide`)
      .send({});
    expect(post.status).toBe(200);
    expect(post.body).toMatchObject({
      status: 'ready',
      stale: false,
      currentHeadSha: HEAD_SHA_1,
    });
    expect(post.body.guide.headSha).toBe(HEAD_SHA_1);

    for (const suffix of [
      `?repo=QwenLM/qwen-code&headSha=${upperSha}`,
      `?repo=QwenLM/qwen-code&headSha=${HEAD_SHA_1}`,
      '',
    ]) {
      const get = await request(app).get(
        `/workspaces/${primary.workspaceId}/github/prs/42/review-guide${suffix}`,
      );
      expect(get.status).toBe(200);
      expect(get.body).toMatchObject({
        status: 'ready',
        stale: false,
        cached: true,
        currentHeadSha: HEAD_SHA_1,
      });
    }
    expect(fetchMeta).toHaveBeenCalled();
    expect(generateFn).toHaveBeenCalledTimes(1);
  });
});
