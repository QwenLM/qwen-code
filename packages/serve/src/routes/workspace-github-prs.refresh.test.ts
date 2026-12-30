/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createGitHubPullRequest,
  fetchGitHubPullRequestFiles,
  fetchGitHubPullRequests,
  type FetchGitHubPullRequestFilesResult,
  type FetchGitHubPullRequestsResult,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { updateGitHubPullRequestBranch } from '@qwen-code/qwen-code-core/utils/github-pr-actions.js';
import { resolveWorkspacePullRequestUrl } from '@qwen-code/qwen-code-core/utils/github-pr-maintainer-actions.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceGitHubPrRoutesBundle } from './workspace-github-pr-bundle.js';
import { registerWorkspaceQualifiedGitHubPrsRoutes } from './workspace-github-prs.js';

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-prs.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
    >()),
    createGitHubPullRequest: vi.fn(),
    fetchGitHubPullRequestFiles: vi.fn(),
    fetchGitHubPullRequests: vi.fn(),
  }),
);
vi.mock(
  '@qwen-code/qwen-code-core/utils/github-pr-actions.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/github-pr-actions.js')
    >()),
    updateGitHubPullRequestBranch: vi.fn(),
  }),
);
vi.mock(
  '@qwen-code/qwen-code-core/utils/github-pr-maintainer-actions.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/github-pr-maintainer-actions.js')
    >()),
    resolveWorkspacePullRequestUrl: vi.fn(),
  }),
);

const createGitHubPullRequestMock = vi.mocked(createGitHubPullRequest);
const fetchGitHubPullRequestFilesMock = vi.mocked(fetchGitHubPullRequestFiles);
const fetchGitHubPullRequestsMock = vi.mocked(fetchGitHubPullRequests);
const updateGitHubPullRequestBranchMock = vi.mocked(
  updateGitHubPullRequestBranch,
);
const resolveWorkspacePullRequestUrlMock = vi.mocked(
  resolveWorkspacePullRequestUrl,
);

const passthroughMutate = () =>
  ((_req: unknown, _res: unknown, next: () => void) => next()) as never;

function makeRuntime(
  workspaceId: string,
  workspaceCwd: string,
  options: {
    trusted?: boolean;
    generationGuard?: ReturnType<typeof createWorkspaceGenerationGuard>;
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
    },
    bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}

const PR_A = {
  number: 42,
  title: 'Initial PR',
  url: 'https://github.com/o/r/pull/42',
  author: 'octocat',
  headRefName: 'feat/initial',
  state: 'open' as const,
  reviewDecision: 'approved' as const,
  checks: 'passing' as const,
  updatedAt: 1_800_000_000,
};

const PR_B = {
  ...PR_A,
  number: 43,
  title: 'Freshly created PR',
  url: 'https://github.com/o/r/pull/43',
  headRefName: 'feat/fresh',
};

const tempDirs: string[] = [];

function makeTempGitRepo(): { repoRoot: string; subA: string; subB: string } {
  const repoRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'ws-gh-prs-cache-key-'),
  );
  tempDirs.push(repoRoot);
  fs.mkdirSync(path.join(repoRoot, '.git'));
  const subA = path.join(repoRoot, 'packages', 'alpha');
  const subB = path.join(repoRoot, 'packages', 'beta');
  fs.mkdirSync(subA, { recursive: true });
  fs.mkdirSync(subB, { recursive: true });
  return { repoRoot, subA, subB };
}

async function startServer(
  app: express.Express,
): Promise<{ server: http.Server; port: number }> {
  return await new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, port: addr.port });
    });
    server.on('error', reject);
  });
}

async function stopServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

interface JsonResponse {
  status: number;
  body: { pullRequests?: unknown; fetchedAt?: number };
}

function requestJson(port: number, pathname: string): Promise<JsonResponse> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { hostname: '127.0.0.1', port, path: pathname },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body:
              raw.length > 0 ? (JSON.parse(raw) as JsonResponse['body']) : {},
          }),
        );
      },
    );
    req.on('error', reject);
  });
}

describe('workspace GitHub PR list refresh, cache normalization, and cancellation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns fetchedAt and preserves the same timestamp on cache hits', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [PR_A],
    });
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('primary', '/work/main'),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
      cacheTtlMs: 60_000,
    });

    const first = await request(app).get('/workspaces/primary/github/prs');
    await new Promise((resolve) => setTimeout(resolve, 15));
    const second = await request(app).get('/workspaces/primary/github/prs');

    expect(first.status).toBe(200);
    expect(typeof first.body.fetchedAt).toBe('number');
    expect(second.status).toBe(200);
    expect(second.body.fetchedAt).toBe(first.body.fetchedAt);
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
  });

  it('shares the PR cache across sibling subdirectories of the same git root', async () => {
    const { subA, subB } = makeTempGitRepo();
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [PR_A],
    });

    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('primary', subA),
        makeRuntime('secondary', subB),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
      cacheTtlMs: 60_000,
    });

    const first = await request(app).get('/workspaces/primary/github/prs');
    const second = await request(app).get('/workspaces/secondary/github/prs');

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body.workspaceCwd).toBe(subA);
    expect(second.body.workspaceCwd).toBe(subB);
    expect(second.body.fetchedAt).toBe(first.body.fetchedAt);
    expect(second.body.pullRequests).toEqual([PR_A]);
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
  });

  it('bypasses a warm TTL cache on ?refresh=1 and ?refresh=true while coalescing concurrent refreshes', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValueOnce({
      kind: 'ok',
      pullRequests: [PR_A],
    });

    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('primary', '/work/main'),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
      cacheTtlMs: 60_000,
    });

    const { server, port } = await startServer(app);
    try {
      const initial = await requestJson(port, '/workspaces/primary/github/prs');
      expect(initial.status).toBe(200);
      expect(initial.body.pullRequests).toEqual([PR_A]);

      let resolveRefresh!: (result: FetchGitHubPullRequestsResult) => void;
      let markRefreshEntered!: () => void;
      const refreshEntered = new Promise<void>((resolve) => {
        markRefreshEntered = resolve;
      });
      fetchGitHubPullRequestsMock.mockImplementationOnce(() => {
        markRefreshEntered();
        return new Promise((resolve) => {
          resolveRefresh = resolve;
        });
      });

      let arrivals = 0;
      let markBothArrived!: () => void;
      const bothArrived = new Promise<void>((resolve) => {
        markBothArrived = resolve;
      });
      server.on('request', () => {
        arrivals += 1;
        if (arrivals === 2) markBothArrived();
      });

      const p1 = requestJson(port, '/workspaces/primary/github/prs?refresh=1');
      const p2 = requestJson(
        port,
        '/workspaces/primary/github/prs?refresh=true',
      );
      await bothArrived;
      await refreshEntered;
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);

      resolveRefresh({ kind: 'ok', pullRequests: [PR_A, PR_B] });
      const [r1, r2] = await Promise.all([p1, p2]);

      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r1.body.pullRequests).toEqual([PR_A, PR_B]);
      expect(r2.body.pullRequests).toEqual([PR_A, PR_B]);
      expect(r1.body.fetchedAt).toBe(r2.body.fetchedAt);
      expect(r1.body.fetchedAt).toBeGreaterThanOrEqual(initial.body.fetchedAt!);

      const cachedAfterRefresh = await requestJson(
        port,
        '/workspaces/primary/github/prs',
      );
      expect(cachedAfterRefresh.status).toBe(200);
      expect(cachedAfterRefresh.body.pullRequests).toEqual([PR_A, PR_B]);
      expect(cachedAfterRefresh.body.fetchedAt).toBe(r1.body.fetchedAt);
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
    } finally {
      await stopServer(server);
    }
  });

  it('omits the canned English guidance from github_cli_unavailable 502 responses', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'cli_unavailable' });

    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('primary', '/work/main'),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const res = await request(app).get('/workspaces/primary/github/prs');
    expect(res.status).toBe(502);
    expect(res.body).toEqual({
      code: 'github_cli_unavailable',
      status: 502,
    });
  });

  it('invalidates the shared git-root list cache when POST /create succeeds', async () => {
    const { subA, subB } = makeTempGitRepo();
    fetchGitHubPullRequestsMock
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR_A] })
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR_A, PR_B] });
    createGitHubPullRequestMock.mockResolvedValue({
      kind: 'ok',
      url: PR_B.url,
      number: PR_B.number,
    });

    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('primary', subA),
        makeRuntime('secondary', subB),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
      cacheTtlMs: 60_000,
    });

    const before = await request(app).get('/workspaces/primary/github/prs');
    expect(before.body.pullRequests).toEqual([PR_A]);

    const created = await request(app)
      .post('/workspaces/secondary/github/prs/create')
      .send({ title: 'Freshly created PR' });
    expect(created.status).toBe(201);

    const after = await request(app).get('/workspaces/primary/github/prs');
    expect(after.status).toBe(200);
    expect(after.body.pullRequests).toEqual([PR_A, PR_B]);
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
  });

  it('invalidates the nested git-root list cache when POST /create uses a ?cwd= checkout', async () => {
    const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-gh-prs-nested-'));
    tempDirs.push(outer);
    const nested = path.join(outer, 'nested');
    fs.mkdirSync(nested, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: outer });
    execFileSync('git', ['init', '-q'], { cwd: nested });

    fetchGitHubPullRequestsMock
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR_A] })
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR_A, PR_B] });
    createGitHubPullRequestMock.mockResolvedValue({
      kind: 'ok',
      url: PR_B.url,
      number: PR_B.number,
    });

    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('primary', outer),
        makeRuntime('secondary', nested),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
      cacheTtlMs: 60_000,
    });

    const before = await request(app).get('/workspaces/secondary/github/prs');
    expect(before.status).toBe(200);
    expect(before.body.pullRequests).toEqual([PR_A]);

    const created = await request(app)
      .post(
        `/workspaces/primary/github/prs/create?cwd=${encodeURIComponent(nested)}`,
      )
      .send({ title: 'Nested PR' });
    expect(created.status).toBe(201);

    const after = await request(app).get('/workspaces/secondary/github/prs');
    expect(after.status).toBe(200);
    expect(after.body.pullRequests).toEqual([PR_A, PR_B]);
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
  });

  it('keeps a newer in-flight load cached when a stale pre-create GET settles not_a_repo', async () => {
    let resolveStale!: (result: FetchGitHubPullRequestsResult) => void;
    let resolveNew!: (result: FetchGitHubPullRequestsResult) => void;
    fetchGitHubPullRequestsMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStale = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveNew = resolve;
          }),
      )
      .mockResolvedValue({ kind: 'ok', pullRequests: [PR_A] });
    createGitHubPullRequestMock.mockResolvedValue({
      kind: 'ok',
      url: PR_B.url,
      number: PR_B.number,
    });

    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('primary', '/work/main'),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
      cacheTtlMs: 60_000,
    });

    const staleGet = request(app)
      .get('/workspaces/primary/github/prs')
      .then((res) => res);
    await vi.waitFor(() =>
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1),
    );

    const created = await request(app)
      .post('/workspaces/primary/github/prs/create')
      .send({ title: 'Freshly created PR' });
    expect(created.status).toBe(201);

    const newGet = request(app)
      .get('/workspaces/primary/github/prs')
      .then((res) => res);
    await vi.waitFor(() =>
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2),
    );

    resolveStale({ kind: 'not_a_repo' });
    const staleRes = await staleGet;
    expect(staleRes.status).toBe(200);
    expect(staleRes.body.available).toBe(false);

    resolveNew({ kind: 'ok', pullRequests: [PR_A, PR_B] });
    const newRes = await newGet;
    expect(newRes.status).toBe(200);
    expect(newRes.body.pullRequests).toEqual([PR_A, PR_B]);

    const cached = await request(app).get('/workspaces/primary/github/prs');
    expect(cached.status).toBe(200);
    expect(cached.body.pullRequests).toEqual([PR_A, PR_B]);
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
  });

  it('does not let a pre-create in-flight GET repopulate the cache after POST /create invalidates it', async () => {
    let resolveStaleGet!: (result: FetchGitHubPullRequestsResult) => void;
    fetchGitHubPullRequestsMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStaleGet = resolve;
          }),
      )
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR_A, PR_B] });
    createGitHubPullRequestMock.mockResolvedValue({
      kind: 'ok',
      url: PR_B.url,
      number: PR_B.number,
    });

    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('primary', '/work/main'),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
      cacheTtlMs: 60_000,
    });

    const staleGetPromise = request(app)
      .get('/workspaces/primary/github/prs')
      .then((res) => res);
    await vi.waitFor(() =>
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1),
    );

    const created = await request(app)
      .post('/workspaces/primary/github/prs/create')
      .send({ title: 'Freshly created PR' });
    expect(created.status).toBe(201);

    resolveStaleGet({ kind: 'ok', pullRequests: [PR_A] });
    await staleGetPromise;

    const freshGet = await request(app).get('/workspaces/primary/github/prs');
    expect(freshGet.status).toBe(200);
    expect(freshGet.body.pullRequests).toEqual([PR_A, PR_B]);
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
  });

  it('rejects GET /github/prs when generationGuard closes before or during the fetch', async () => {
    const preClosedGuard = createWorkspaceGenerationGuard();
    preClosedGuard.close();

    const appPre = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(appPre, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('primary', '/work/main', {
          generationGuard: preClosedGuard,
        }),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const preRes = await request(appPre).get('/workspaces/primary/github/prs');
    expect(preRes.status).toBe(503);
    expect(preRes.body.code).toBe('workspace_runtime_unavailable');
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();

    const midGuard = createWorkspaceGenerationGuard();
    let resolveLoad!: (result: FetchGitHubPullRequestsResult) => void;
    fetchGitHubPullRequestsMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLoad = resolve;
        }),
    );

    const appMid = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(appMid, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('primary', '/work/main', { generationGuard: midGuard }),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const pending = request(appMid)
      .get('/workspaces/primary/github/prs')
      .then((res) => res);
    await vi.waitFor(() =>
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1),
    );
    midGuard.close();
    resolveLoad({ kind: 'ok', pullRequests: [PR_A] });

    const midRes = await pending;
    expect(midRes.status).toBe(503);
    expect(midRes.body.code).toBe('workspace_runtime_unavailable');
  });

  it('aborts the in-flight gh call when the sole client disconnects and allows an immediate retry', async () => {
    const signals: AbortSignal[] = [];
    fetchGitHubPullRequestsMock
      .mockImplementationOnce(
        (_cwd, _env, options) =>
          new Promise((resolve) => {
            const sig = options?.signal;
            if (sig) {
              signals.push(sig);
              sig.addEventListener(
                'abort',
                () =>
                  resolve({
                    kind: 'failed',
                    message: 'aborted',
                    gitRoot: '/work/main',
                  }),
                { once: true },
              );
            }
          }),
      )
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR_A] });

    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('primary', '/work/main'),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
      cacheTtlMs: 60_000,
    });

    const { server, port } = await startServer(app);
    try {
      const req = http.get({
        hostname: '127.0.0.1',
        port,
        path: '/workspaces/primary/github/prs',
      });
      req.on('error', () => {});

      await vi.waitFor(() => expect(signals).toHaveLength(1));
      expect(signals[0]!.aborted).toBe(false);

      req.destroy();
      await vi.waitFor(() => expect(signals[0]!.aborted).toBe(true));

      const retryRes = await request(app).get('/workspaces/primary/github/prs');
      expect(retryRes.status).toBe(200);
      expect(retryRes.body.pullRequests).toEqual([PR_A]);
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
    } finally {
      await stopServer(server);
    }
  });

  it('evicts an unsettled entry before abort even when the aborted fetch never settles', async () => {
    const signals: AbortSignal[] = [];
    fetchGitHubPullRequestsMock
      .mockImplementationOnce((_cwd, _env, options) => {
        if (options?.signal) signals.push(options.signal);
        return new Promise(() => {});
      })
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR_A] });

    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('primary', '/work/main'),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
      cacheTtlMs: 60_000,
    });

    const { server, port } = await startServer(app);
    try {
      const req = http.get({
        hostname: '127.0.0.1',
        port,
        path: '/workspaces/primary/github/prs',
      });
      req.on('error', () => {});

      await vi.waitFor(() => expect(signals).toHaveLength(1));
      req.destroy();
      await vi.waitFor(() => expect(signals[0]!.aborted).toBe(true));

      const retryRes = await Promise.race([
        request(app).get('/workspaces/primary/github/prs'),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error('hung on evicted entry')),
            1000,
          );
          timer.unref?.();
        }),
      ]);
      expect(retryRes.status).toBe(200);
      expect(retryRes.body.pullRequests).toEqual([PR_A]);
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
    } finally {
      await stopServer(server);
    }
  });

  it('preserves a shared in-flight gh load when client A disconnects while client B is still waiting, and aborts only when all subscribers disconnect', async () => {
    const signals: AbortSignal[] = [];
    let resolveShared!: (result: FetchGitHubPullRequestsResult) => void;
    fetchGitHubPullRequestsMock
      .mockImplementationOnce(
        (_cwd, _env, options) =>
          new Promise((resolve) => {
            if (options?.signal) signals.push(options.signal);
            resolveShared = resolve;
          }),
      )
      .mockImplementationOnce(
        (_cwd, _env, options) =>
          new Promise((resolve) => {
            const sig = options?.signal;
            if (sig) {
              signals.push(sig);
              sig.addEventListener(
                'abort',
                () =>
                  resolve({
                    kind: 'failed',
                    message: 'aborted',
                    gitRoot: '/work/main',
                  }),
                { once: true },
              );
            }
          }),
      );

    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('primary', '/work/main'),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
      cacheTtlMs: 0,
    });

    const { server, port } = await startServer(app);
    const serverRequests: Array<{ closed: Promise<void> }> = [];
    server.on('request', (_req, res) => {
      let markClosed!: () => void;
      const closed = new Promise<void>((resolve) => {
        markClosed = resolve;
      });
      res.on('close', () => markClosed());
      serverRequests.push({ closed });
    });
    try {
      // Scenario 1: Client A and Client B coalesce; A disconnects, B must succeed.
      const reqA = http.get({
        hostname: '127.0.0.1',
        port,
        path: '/workspaces/primary/github/prs',
      });
      reqA.on('error', () => {});

      await vi.waitFor(() => expect(signals).toHaveLength(1));

      const responseB = new Promise<{ status: number; body: string }>(
        (resolve, reject) => {
          const reqB = http.get(
            {
              hostname: '127.0.0.1',
              port,
              path: '/workspaces/primary/github/prs',
            },
            (res) => {
              let body = '';
              res.setEncoding('utf8');
              res.on('data', (chunk) => {
                body += chunk;
              });
              res.on('end', () =>
                resolve({ status: res.statusCode ?? 0, body }),
              );
            },
          );
          reqB.on('error', reject);
        },
      );

      // Request B has subscribed once the server has dispatched both requests.
      await vi.waitFor(() => expect(serverRequests).toHaveLength(2));
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);

      reqA.destroy();
      await serverRequests[0]!.closed;
      expect(signals[0]!.aborted).toBe(false);

      resolveShared({ kind: 'ok', pullRequests: [PR_A] });
      const resB = await responseB;
      expect(resB.status).toBe(200);
      expect(JSON.parse(resB.body)).toMatchObject({
        available: true,
        pullRequests: [PR_A],
      });

      // Scenario 2: Two clients share a load; A disconnects (still alive), then B disconnects -> aborts.
      const reqC = http.get({
        hostname: '127.0.0.1',
        port,
        path: '/workspaces/primary/github/prs',
      });
      reqC.on('error', () => {});
      await vi.waitFor(() => expect(signals).toHaveLength(2));

      const reqD = http.get({
        hostname: '127.0.0.1',
        port,
        path: '/workspaces/primary/github/prs',
      });
      reqD.on('error', () => {});
      await vi.waitFor(() => expect(serverRequests).toHaveLength(4));
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);

      reqC.destroy();
      await serverRequests[2]!.closed;
      expect(signals[1]!.aborted).toBe(false);

      reqD.destroy();
      await vi.waitFor(() => expect(signals[1]!.aborted).toBe(true));
    } finally {
      await stopServer(server);
    }
  });

  it('routes synchronous throws from fetchGitHubPullRequests through sendBridgeError', async () => {
    fetchGitHubPullRequestsMock.mockImplementationOnce(() => {
      throw new Error('sync boom');
    });

    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('primary', '/work/main'),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const res = await request(app).get('/workspaces/primary/github/prs');
    expect(res.status).toBe(500);
    expect(res.body.error).toContain('sync boom');
  });

  it('clears in-flight PR files coalescing on PR mutations without disrupting other PRs', async () => {
    const headA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const headB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const { repoRoot } = makeTempGitRepo();
    let resolve42A!: (result: FetchGitHubPullRequestFilesResult) => void;
    let resolve99!: (result: FetchGitHubPullRequestFilesResult) => void;
    const files42A = new Promise<FetchGitHubPullRequestFilesResult>((r) => {
      resolve42A = r;
    });
    const files99 = new Promise<FetchGitHubPullRequestFilesResult>((r) => {
      resolve99 = r;
    });
    const files42B: FetchGitHubPullRequestFilesResult = {
      kind: 'ok',
      files: {
        files: [{ path: 'new-B.ts', additions: 4, deletions: 1 }],
        hiddenCount: 0,
        additions: 4,
        deletions: 1,
        headSha: headB,
      },
    };
    let pr42Calls = 0;
    let pr99Calls = 0;
    fetchGitHubPullRequestFilesMock.mockImplementation((_cwd, prNum) => {
      if (prNum === 42) {
        pr42Calls += 1;
        return pr42Calls === 1 ? files42A : Promise.resolve(files42B);
      }
      pr99Calls += 1;
      return files99;
    });
    resolveWorkspacePullRequestUrlMock.mockResolvedValue({
      kind: 'ok',
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
      host: 'github.com',
    });
    updateGitHubPullRequestBranchMock.mockResolvedValue({
      kind: 'ok',
      message: 'Branch updated.',
    });

    const app = express();
    app.use(express.json());
    registerWorkspaceGitHubPrRoutesBundle(app, {
      workspaceRegistry: createWorkspaceRegistry([
        makeRuntime('primary', repoRoot),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const { server, port } = await startServer(app);
    const base = `http://127.0.0.1:${port}`;
    try {
      const first42Promise = fetch(
        `${base}/workspaces/primary/github/prs/42/files`,
      );
      const first99Promise = fetch(
        `${base}/workspaces/primary/github/prs/99/files`,
      );
      await vi.waitFor(() => {
        expect(pr42Calls).toBe(1);
        expect(pr99Calls).toBe(1);
      });

      const updateRes = await fetch(
        `${base}/workspaces/primary/github/prs/42/update-branch`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ expectedHeadSha: headA }),
        },
      );
      expect(updateRes.status).toBe(200);

      // Reopen Changes while the first read is still pending: PR #42 must not
      // join the stale head-A read, while untouched PR #99 still coalesces.
      const second42Promise = fetch(
        `${base}/workspaces/primary/github/prs/42/files`,
      );
      await vi.waitFor(() => expect(pr42Calls).toBe(2), { timeout: 500 });
      const second42 = await second42Promise;
      expect(second42.status).toBe(200);
      expect(await second42.json()).toMatchObject({
        available: true,
        headSha: headB,
        files: [{ path: 'new-B.ts', additions: 4, deletions: 1 }],
      });

      const second99Promise = fetch(
        `${base}/workspaces/primary/github/prs/99/files`,
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(pr99Calls).toBe(1);

      resolve42A({
        kind: 'ok',
        files: {
          files: [{ path: 'old-A.ts', additions: 1, deletions: 1 }],
          hiddenCount: 0,
          additions: 1,
          deletions: 1,
          headSha: headA,
        },
      });
      resolve99({
        kind: 'ok',
        files: {
          files: [{ path: 'pr99.ts', additions: 2, deletions: 0 }],
          hiddenCount: 0,
          additions: 2,
          deletions: 0,
          headSha: headA,
        },
      });
      const [res42A, res99A, res99B] = await Promise.all([
        first42Promise.then((r) => r.json()),
        first99Promise.then((r) => r.json()),
        second99Promise.then((r) => r.json()),
      ]);
      expect(res42A.headSha).toBe(headA);
      expect(res99A.headSha).toBe(headA);
      expect(res99B.headSha).toBe(headA);
    } finally {
      resolve42A({ kind: 'not_a_repo' });
      resolve99({ kind: 'not_a_repo' });
      await stopServer(server);
    }
  });
});
