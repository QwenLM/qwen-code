/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getGitWorkingTreeStatus,
  type GitWorkingTreeStatus,
} from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import * as branchWorktreePreparation from '../branch-worktree-preparation.js';
import * as routeRuntime from '../workspace-route-runtime.js';
import * as worktreeRoot from '../server/worktree-root.js';
import { sendBridgeError } from '../server/error-response.js';
import type { WorkspaceGitState } from '../workspace-git-state.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  registerWorkspaceGitRoutes,
  registerWorkspaceQualifiedGitRoutes,
} from './workspace-git.js';
import { WORKTREE_GIT_CACHE_TTL_MS } from './worktree-git-cache.js';

vi.mock('@qwen-code/qwen-code-core/utils/gitDiff.js', () => ({
  getGitWorkingTreeStatus: vi.fn(),
}));

const getGitWorkingTreeStatusMock = vi.mocked(getGitWorkingTreeStatus);

afterEach(() => {
  vi.restoreAllMocks();
  getGitWorkingTreeStatusMock.mockReset();
});

function runtime(
  workspaceId: string,
  workspaceCwd: string,
  trusted: boolean,
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: workspaceId === 'primary',
    trusted,
    bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
  } as WorkspaceRuntime;
}

function registry(runtimes: WorkspaceRuntime[]): WorkspaceRegistry {
  return createWorkspaceRegistry(runtimes);
}

function workingTreeStatus(
  overrides: Partial<GitWorkingTreeStatus> = {},
): GitWorkingTreeStatus {
  return {
    branch: 'feature',
    detached: false,
    hasHead: true,
    hasUpstream: true,
    ahead: 0,
    behind: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    stashCount: 0,
    ...overrides,
  };
}

function mountWorktreeRoute(
  generationGuard?: ReturnType<typeof createWorkspaceGenerationGuard>,
) {
  const worktreeCwd = '/work/main/.qwen/worktrees/one';
  const primary = {
    ...runtime('primary', '/work/main', true),
    ...(generationGuard ? { generationGuard } : {}),
  };
  primary.bridge.getSessionExecutionSnapshot = vi.fn();
  const getStatus = vi.fn();
  const app = express();
  registerWorkspaceQualifiedGitRoutes(app, {
    daemonEnv: {},
    workspaceRegistry: registry([primary]),
    gitState: { getStatus } as unknown as WorkspaceGitState,
    sendBridgeError,
  });
  const resolveGitCwd = vi
    .spyOn(routeRuntime, 'resolveSessionManagedGitCwdForRoute')
    .mockImplementation(async (req) =>
      typeof req.query['cwd'] === 'string' ? req.query['cwd'] : worktreeCwd,
    );
  return { app, getStatus, worktreeCwd, resolveGitCwd };
}

describe('workspace Git routes', () => {
  it('returns Git status for the bound workspace', async () => {
    const app = express();
    const bridge = runtime('primary', '/work/main', true).bridge;
    const getStatus = vi.fn(async () => ({
      v: 1 as const,
      workspaceCwd: '/work/main',
      branch: 'main',
    }));
    registerWorkspaceGitRoutes(app, {
      boundWorkspace: '/work/main',
      bridge,
      gitState: { getStatus } as unknown as WorkspaceGitState,
      sendBridgeError,
    });

    const response = await request(app).get('/workspace/git');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      v: 1,
      workspaceCwd: '/work/main',
      branch: 'main',
    });
    expect(getStatus).toHaveBeenCalledWith('/work/main', bridge, {
      wait: false,
    });
  });

  it('passes wait:true through to the bound workspace git state', async () => {
    const app = express();
    const bridge = runtime('primary', '/work/main', true).bridge;
    const getStatus = vi.fn(async () => ({
      v: 1 as const,
      workspaceCwd: '/work/main',
      branch: 'main',
    }));
    registerWorkspaceGitRoutes(app, {
      boundWorkspace: '/work/main',
      bridge,
      gitState: { getStatus } as unknown as WorkspaceGitState,
      sendBridgeError,
    });

    const response = await request(app).get('/workspace/git?wait=1');

    expect(response.status).toBe(200);
    expect(getStatus).toHaveBeenCalledWith('/work/main', bridge, {
      wait: true,
    });
  });

  it('returns a structured error when bound Git status fails', async () => {
    const app = express();
    const bridge = runtime('primary', '/work/main', true).bridge;
    const getStatus = vi.fn(async () => {
      throw Object.assign(new Error('git failed'), {
        code: 'git_status_failed',
      });
    });
    registerWorkspaceGitRoutes(app, {
      boundWorkspace: '/work/main',
      bridge,
      gitState: { getStatus } as unknown as WorkspaceGitState,
      sendBridgeError,
    });

    const response = await request(app).get('/workspace/git');

    expect(response.status).toBe(500);
    expect(response.body).toMatchObject({
      error: 'git failed',
      code: 'git_status_failed',
    });
  });

  it('uses the selected trusted workspace runtime', async () => {
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const secondary = runtime('secondary', '/work/secondary', true);
    const getStatus = vi.fn(async () => ({
      v: 1 as const,
      workspaceCwd: secondary.workspaceCwd,
      branch: 'feature/web-shell',
    }));
    registerWorkspaceQualifiedGitRoutes(app, {
      daemonEnv: {},
      workspaceRegistry: registry([primary, secondary]),
      gitState: { getStatus } as unknown as WorkspaceGitState,
      sendBridgeError,
    });

    const response = await request(app).get('/workspaces/secondary/git');

    expect(response.status).toBe(200);
    expect(response.body.branch).toBe('feature/web-shell');
    expect(getStatus).toHaveBeenCalledWith(
      secondary.workspaceCwd,
      secondary.bridge,
      { wait: false },
    );
  });

  it('passes wait:true through to the qualified workspace git state', async () => {
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const getStatus = vi.fn(async () => ({
      v: 1 as const,
      workspaceCwd: primary.workspaceCwd,
      branch: 'main',
    }));
    registerWorkspaceQualifiedGitRoutes(app, {
      daemonEnv: {},
      workspaceRegistry: registry([primary]),
      gitState: { getStatus } as unknown as WorkspaceGitState,
      sendBridgeError,
    });

    const response = await request(app).get('/workspaces/primary/git?wait=1');

    expect(response.status).toBe(200);
    expect(getStatus).toHaveBeenCalledWith(
      primary.workspaceCwd,
      primary.bridge,
      {
        wait: true,
      },
    );
  });

  it('rejects an untrusted workspace before reading Git status', async () => {
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const untrusted = runtime('untrusted', '/work/untrusted', false);
    const getStatus = vi.fn();
    registerWorkspaceQualifiedGitRoutes(app, {
      daemonEnv: {},
      workspaceRegistry: registry([primary, untrusted]),
      gitState: { getStatus } as unknown as WorkspaceGitState,
      sendBridgeError,
    });

    const response = await request(app).get('/workspaces/untrusted/git');

    expect(response.status).toBe(403);
    expect(response.body.code).toBe('untrusted_workspace');
    expect(getStatus).not.toHaveBeenCalled();
  });

  it('rejects a closed generation before reading Git status', async () => {
    const generationGuard = createWorkspaceGenerationGuard();
    generationGuard.close();
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const secondary = {
      ...runtime('secondary', '/work/secondary', true),
      generationGuard,
    };
    const getStatus = vi.fn();
    registerWorkspaceQualifiedGitRoutes(app, {
      daemonEnv: {},
      workspaceRegistry: registry([primary, secondary]),
      gitState: { getStatus } as unknown as WorkspaceGitState,
      sendBridgeError,
    });

    const response = await request(app).get('/workspaces/secondary/git');

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('workspace_runtime_unavailable');
    expect(getStatus).not.toHaveBeenCalled();
  });

  it('rejects an unknown workspace before reading Git status', async () => {
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const getStatus = vi.fn();
    registerWorkspaceQualifiedGitRoutes(app, {
      daemonEnv: {},
      workspaceRegistry: registry([primary]),
      gitState: { getStatus } as unknown as WorkspaceGitState,
      sendBridgeError,
    });

    const response = await request(app).get('/workspaces/missing/git');

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      code: 'workspace_mismatch',
    });
    expect(getStatus).not.toHaveBeenCalled();
  });

  it('returns a structured error when qualified Git status fails', async () => {
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const getStatus = vi.fn(async () => {
      throw Object.assign(new Error('qualified git failed'), {
        data: { reason: 'watcher' },
      });
    });
    registerWorkspaceQualifiedGitRoutes(app, {
      daemonEnv: {},
      workspaceRegistry: registry([primary]),
      gitState: { getStatus } as unknown as WorkspaceGitState,
      sendBridgeError,
    });

    const response = await request(app).get('/workspaces/primary/git');

    expect(response.status).toBe(500);
    expect(response.body).toMatchObject({
      error: 'qualified git failed',
      data: { reason: 'watcher' },
    });
  });
});

describe('qualified worktree Git status caching', () => {
  it('hits the TTL cache, refreshes after expiry and on wait=1 without watchers', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    getGitWorkingTreeStatusMock.mockResolvedValue(workingTreeStatus());
    const { app, getStatus } = mountWorktreeRoute();

    const first = await request(app).get('/workspaces/primary/git');
    now.mockReturnValue(1_500);
    const hit = await request(app).get('/workspaces/primary/git');

    expect(first.status).toBe(200);
    expect(hit.status).toBe(200);
    expect(first.body.computedAt).toBe(1_000);
    expect(hit.body.computedAt).toBe(1_000);
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(1);
    expect(hit.headers['etag']).toBe(first.headers['etag']);

    const expiredAt = 1_000 + WORKTREE_GIT_CACHE_TTL_MS;
    now.mockReturnValue(expiredAt);
    const expired = await request(app).get('/workspaces/primary/git');
    expect(expired.status).toBe(200);
    expect(expired.body.computedAt).toBe(expiredAt);
    expect(expired.headers['etag']).toBe(first.headers['etag']);
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(2);

    const forcedAt = expiredAt + 1_000;
    now.mockReturnValue(forcedAt);
    const forced = await request(app).get('/workspaces/primary/git?wait=1');
    expect(forced.status).toBe(200);
    expect(forced.body.computedAt).toBe(forcedAt);
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(3);
    expect(getStatus).not.toHaveBeenCalled();
  });

  it('retries unresolved status instead of caching a null branch', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    getGitWorkingTreeStatusMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(workingTreeStatus());
    const { app, getStatus } = mountWorktreeRoute();

    const unavailable = await request(app).get('/workspaces/primary/git');
    expect(unavailable.status).toBe(200);
    expect(unavailable.body.branch).toBeNull();

    const recovered = await request(app).get('/workspaces/primary/git');
    expect(recovered.status).toBe(200);
    expect(recovered.body.branch).toBe('feature');
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(2);

    const cached = await request(app)
      .get('/workspaces/primary/git')
      .set('If-None-Match', recovered.headers['etag'] as string);
    expect(cached.status).toBe(304);
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(2);
    expect(getStatus).not.toHaveBeenCalled();
  });

  it('retries after a forced refresh fails on a cached healthy snapshot', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    getGitWorkingTreeStatusMock
      .mockResolvedValueOnce(workingTreeStatus())
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(workingTreeStatus());
    const { app, getStatus } = mountWorktreeRoute();

    const seeded = await request(app).get('/workspaces/primary/git');
    expect(seeded.status).toBe(200);
    expect(seeded.body.branch).toBe('feature');

    const forced = await request(app)
      .get('/workspaces/primary/git')
      .query({ wait: '1' });
    expect(forced.status).toBe(200);
    expect(forced.body.branch).toBeNull();

    const recovered = await request(app).get('/workspaces/primary/git');
    expect(recovered.status).toBe(200);
    expect(recovered.body.branch).toBe('feature');
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(3);
    expect(getStatus).not.toHaveBeenCalled();
  });

  it('shares one in-flight probe across concurrent unavailable reads', async () => {
    let finish!: (status: null) => void;
    getGitWorkingTreeStatusMock.mockReturnValue(
      new Promise<null>((resolve) => {
        finish = resolve;
      }),
    );
    const { app, getStatus, resolveGitCwd } = mountWorktreeRoute();
    const pending = Array.from({ length: 5 }, () =>
      request(app)
        .get('/workspaces/primary/git')
        .then((response) => response),
    );

    try {
      await vi.waitFor(() => expect(resolveGitCwd).toHaveBeenCalledTimes(5));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(1);
    } finally {
      finish(null);
    }
    const responses = await Promise.all(pending);

    expect(responses.map((response) => response.status)).toEqual([
      200, 200, 200, 200, 200,
    ]);
    expect(responses.every((response) => response.body.branch === null)).toBe(
      true,
    );
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(1);
    expect(getStatus).not.toHaveBeenCalled();
  });

  it('bounds the cache with LRU eviction without creating watcher entries', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const firstPath = '/work/main/.qwen/worktrees/first';
    const evictedPath = '/work/main/.qwen/worktrees/evicted';
    getGitWorkingTreeStatusMock.mockImplementation(async (cwd) =>
      workingTreeStatus({ branch: cwd }),
    );
    const { app, getStatus } = mountWorktreeRoute();
    const get = (cwd: string) =>
      request(app).get('/workspaces/primary/git').query({ cwd });

    await get(firstPath);
    await get(evictedPath);
    await get(firstPath);
    for (let index = 2; index <= 64; index += 1) {
      const response = await get(`/work/main/.qwen/worktrees/${index}`);
      expect(response.status).toBe(200);
    }

    await get(firstPath);
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(65);
    await get(evictedPath);
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(66);
    expect(
      getGitWorkingTreeStatusMock.mock.calls.filter(
        ([cwd]) => cwd === firstPath,
      ),
    ).toHaveLength(1);
    expect(
      getGitWorkingTreeStatusMock.mock.calls.filter(
        ([cwd]) => cwd === evictedPath,
      ),
    ).toHaveLength(2);
    expect(getStatus).not.toHaveBeenCalled();
  });

  it.each(['late-evicted', null])(
    'preserves the replacement when an evicted probe returns %s',
    async (branch) => {
      const cwd = '/work/main/.qwen/worktrees/evicted';
      let finishFirst!: (status: GitWorkingTreeStatus | null) => void;
      let release!: () => void;
      const original = new Promise<GitWorkingTreeStatus | null>((resolve) => {
        finishFirst = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      getGitWorkingTreeStatusMock
        .mockReturnValueOnce(original)
        .mockImplementation(async () => {
          await gate;
          return workingTreeStatus();
        });
      const { app, getStatus, resolveGitCwd } = mountWorktreeRoute();
      const requests: Array<Promise<unknown>> = [];
      const start = (path: string) => {
        const pending = request(app)
          .get('/workspaces/primary/git')
          .query({ cwd: path })
          .then((response) => response);
        requests.push(pending);
        return pending;
      };
      const waitForProbes = (count: number) =>
        vi.waitFor(() => {
          expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(count);
        });

      try {
        const first = start(cwd);
        await waitForProbes(1);
        for (let index = 0; index < 64; index += 1) {
          start(`/work/main/.qwen/worktrees/pending-${index}`);
        }
        await waitForProbes(65);
        const revisited = start(cwd);
        await waitForProbes(66);
        finishFirst(branch === null ? null : workingTreeStatus({ branch }));
        expect((await first).body.branch).toBe(branch);
        const third = start(cwd);
        await vi.waitFor(() => expect(resolveGitCwd).toHaveBeenCalledTimes(67));
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(66);
        release();
        const [fresh, shared] = await Promise.all([revisited, third]);
        expect(fresh.body.branch).toBe('feature');
        expect(shared.body.branch).toBe('feature');
        expect(shared.headers['etag']).toBe(fresh.headers['etag']);
        expect(getStatus).not.toHaveBeenCalled();
      } finally {
        finishFirst(null);
        release();
        await Promise.allSettled(requests);
      }
    },
  );

  it('shares one in-flight Git computation across concurrent requests', async () => {
    let finish!: (status: GitWorkingTreeStatus | null) => void;
    getGitWorkingTreeStatusMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { app, getStatus } = mountWorktreeRoute();
    const pending = Array.from({ length: 5 }, () =>
      request(app)
        .get('/workspaces/primary/git')
        .then((response) => response),
    );

    await vi.waitFor(() => {
      expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(1);
    });
    finish(workingTreeStatus());
    const responses = await Promise.all(pending);

    expect(responses.map((response) => response.status)).toEqual([
      200, 200, 200, 200, 200,
    ]);
    expect(
      new Set(responses.map((response) => response.headers['etag'])).size,
    ).toBe(1);
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(1);
    expect(getStatus).not.toHaveBeenCalled();
  });

  it('uses a stable weak ETag and returns 200 after forced state changes', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    getGitWorkingTreeStatusMock
      .mockResolvedValueOnce(workingTreeStatus())
      .mockResolvedValueOnce(workingTreeStatus({ unstaged: 2 }));
    const { app } = mountWorktreeRoute();

    const first = await request(app).get('/workspaces/primary/git');
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe('no-cache');
    expect(first.headers['etag']).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    expect(first.body.computedAt).toEqual(expect.any(Number));
    const etag = first.headers['etag'] as string;

    const cached = await request(app)
      .get('/workspaces/primary/git')
      .set('If-None-Match', etag);
    expect(cached.status).toBe(304);
    expect(cached.headers['etag']).toBe(etag);
    expect(cached.text).toBe('');
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(1);

    const changed = await request(app)
      .get('/workspaces/primary/git?wait=1')
      .set('If-None-Match', etag);
    expect(changed.status).toBe(200);
    expect(changed.body.unstaged).toBe(2);
    expect(changed.headers['etag']).not.toBe(etag);
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(2);

    const revalidated = await request(app)
      .get('/workspaces/primary/git')
      .set('If-None-Match', changed.headers['etag'] as string);
    expect(revalidated.status).toBe(304);
    expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(2);
  });

  it('serves conditional requests for the primary workspace branch', async () => {
    const { app, getStatus } = mountWorktreeRoute();
    vi.mocked(
      routeRuntime.resolveSessionManagedGitCwdForRoute,
    ).mockResolvedValue('/work/main');
    getStatus
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/main',
        branch: 'main',
        staged: 0,
        computedAt: 1_000,
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/main',
        branch: 'main',
        staged: 0,
        computedAt: 2_000,
      })
      .mockResolvedValueOnce({
        v: 1,
        workspaceCwd: '/work/main',
        branch: 'changed',
        staged: 1,
        computedAt: 3_000,
      });

    const first = await request(app).get('/workspaces/primary/git');
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe('no-cache');
    const cached = await request(app)
      .get('/workspaces/primary/git')
      .set('If-None-Match', first.headers['etag'] as string);
    expect(cached.status).toBe(304);
    expect(cached.text).toBe('');
    expect(cached.headers['etag']).toBe(first.headers['etag']);
    expect(getGitWorkingTreeStatusMock).not.toHaveBeenCalled();

    const changed = await request(app)
      .get('/workspaces/primary/git?wait=1')
      .set('If-None-Match', first.headers['etag'] as string);
    expect(changed.status).toBe(200);
    expect(changed.body.branch).toBe('changed');
    expect(changed.body.staged).toBe(1);
    expect(changed.body.computedAt).toBe(3_000);
    expect(changed.headers['etag']).not.toBe(first.headers['etag']);
    expect(getStatus).toHaveBeenCalledTimes(3);
  });

  it('does not serve an in-flight cached result after the generation closes', async () => {
    const generationGuard = createWorkspaceGenerationGuard();
    let finish!: (status: GitWorkingTreeStatus | null) => void;
    getGitWorkingTreeStatusMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { app, getStatus } = mountWorktreeRoute(generationGuard);
    const pending = request(app)
      .get('/workspaces/primary/git')
      .then((response) => response);

    await vi.waitFor(() => {
      expect(getGitWorkingTreeStatusMock).toHaveBeenCalledTimes(1);
    });
    generationGuard.close();
    finish(workingTreeStatus());
    const response = await pending;

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('workspace_runtime_unavailable');
    expect(getStatus).not.toHaveBeenCalled();
  });

  it('caches capabilities by base and honors forced refresh and base changes', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    getGitWorkingTreeStatusMock.mockResolvedValue(workingTreeStatus());
    const { app, getStatus } = mountWorktreeRoute();
    const base = {
      repoTop: '/work/main',
      checkoutCwd: '/work/main/.qwen/worktrees/one',
      headCommit: 'a'.repeat(40),
      branch: 'feature',
    };
    vi.spyOn(worktreeRoot, 'readRuntimeWorktreeRoot').mockReturnValue({
      normalized: '.qwen/worktrees',
      segments: ['.qwen', 'worktrees'],
      isDefault: true,
    });
    const resolveBase = vi
      .spyOn(branchWorktreePreparation, 'resolveBranchWorktreeBaseCheckout')
      .mockResolvedValue(base);
    const capability = vi
      .spyOn(branchWorktreePreparation, 'isBranchWorktreeCreationSupported')
      .mockResolvedValue(true);
    const sessionId = '00000000-0000-4000-8000-000000000001';
    const get = (force = false) =>
      request(app)
        .get('/workspaces/primary/git')
        .query({ sessionId, ...(force ? { wait: '1' } : {}) });

    const first = await get();
    const cached = await get();
    expect(first.status).toBe(200);
    expect(cached.status).toBe(200);
    expect(first.body.worktreeSupported).toBe(true);
    expect(capability).toHaveBeenCalledTimes(1);

    const forced = await get(true);
    expect(forced.status).toBe(200);
    expect(capability).toHaveBeenCalledTimes(2);

    const changedBase = { ...base, headCommit: 'b'.repeat(40) };
    resolveBase.mockResolvedValue(changedBase);
    const changed = await get();
    expect(changed.status).toBe(200);
    expect(capability).toHaveBeenCalledTimes(3);
    expect(capability).toHaveBeenLastCalledWith(changedBase, '.qwen/worktrees');
    expect(resolveBase).toHaveBeenCalledTimes(4);
    expect(getStatus).not.toHaveBeenCalled();
  });
});
