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
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { listGitWorktrees } from '@qwen-code/qwen-code-core/utils/git-worktrees.js';
import { getGitWorkingTreeStatus } from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceQualifiedGitWorktreeRoutes } from './workspace-git-worktrees.js';
import {
  MAX_WORKTREE_STATUS_BATCH_PATHS,
  WORKTREE_STATUS_PROBE_CONCURRENCY,
} from './workspace-git-worktrees-status-batch.js';

vi.mock('@qwen-code/qwen-code-core/utils/git-worktrees.js', async (real) => ({
  ...(await real<
    typeof import('@qwen-code/qwen-code-core/utils/git-worktrees.js')
  >()),
  commitIsReachable: vi.fn(),
  listGitWorktrees: vi.fn(),
  lockGitWorktree: vi.fn(),
  pruneGitWorktrees: vi.fn(),
  dryRunGitWorktreePrune: vi.fn(),
  removeGitWorktree: vi.fn(),
  unlockGitWorktree: vi.fn(),
  worktreeAdminHoldsModules: vi.fn(),
  worktreeHoldsSubmodules: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/utils/gitDiff.js', () => ({
  getGitWorkingTreeStatus: vi.fn(),
}));

const listMock = vi.mocked(listGitWorktrees);
const statusMock = vi.mocked(getGitWorkingTreeStatus);

const ROOT = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-status-batch-')),
);
const LINKED_PATH = path.join(ROOT, '.qwen', 'worktrees', 'swift-fox');

function writeGitfile(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.git'), 'gitdir: /elsewhere\n');
}

writeGitfile(LINKED_PATH);
fs.mkdirSync(path.join(ROOT, '.git'), { recursive: true });

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

const MAIN = {
  path: ROOT,
  head: 'a'.repeat(40),
  branch: 'main',
  detached: false,
  bare: false,
  isMain: true,
};
const LINKED = {
  path: LINKED_PATH,
  head: 'b'.repeat(40),
  branch: 'qwen/swift-fox',
  detached: false,
  bare: false,
  isMain: false,
};
const CLEAN = {
  branch: 'qwen/swift-fox',
  detached: false,
  hasHead: true,
  hasUpstream: false,
  ahead: 0,
  behind: 0,
  staged: 0,
  unstaged: 0,
  untracked: 0,
  conflicted: 0,
  stashCount: 0,
};

function runtime(
  workspaceId: string,
  workspaceCwd: string,
  trusted = true,
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: workspaceId === 'primary',
    trusted,
    sessionRuntimeBaseDir: path.join(ROOT, '.session-runtime'),
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
    bridge: {
      publishWorkspaceEvent: vi.fn(),
      listWorkspaceSessions: () => [],
    } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}

function runtimeWithOwnEnv() {
  const rt = runtime('primary', ROOT);
  const effectiveEnv = { QWEN_FIXTURE_WORKSPACE: 'primary' };
  (rt as unknown as { env: { effectiveEnv: object } }).env = {
    ...rt.env,
    effectiveEnv,
  };
  return { rt, effectiveEnv };
}

function mount(runtimes: WorkspaceRuntime[]) {
  const app = express();
  app.use(express.json());
  registerWorkspaceQualifiedGitWorktreeRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry(runtimes),
    sendBridgeError,
    mutate:
      () =>
      (_req: unknown, _res: unknown, next: () => void): void =>
        next(),
  });
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  listMock.mockResolvedValue([MAIN, LINKED]);
  statusMock.mockResolvedValue(CLEAN);
});

describe('POST /workspaces/:workspace/git/worktrees/statuses', () => {
  it('lists once, probes in lightweight mode, and returns every status field', async () => {
    statusMock.mockImplementation(async (cwd) =>
      cwd === LINKED.path
        ? {
            ...CLEAN,
            branch: 'qwen/swift-fox',
            staged: 1,
            unstaged: 2,
            untracked: 3,
            conflicted: 4,
            ahead: 5,
            behind: 6,
          }
        : { ...CLEAN, branch: 'main' },
    );
    const { rt, effectiveEnv } = runtimeWithOwnEnv();
    const app = mount([rt]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/statuses')
      .send({ paths: [LINKED.path, MAIN.path] });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      v: 1,
      items: [
        {
          path: LINKED.path,
          available: true,
          branch: 'qwen/swift-fox',
          detached: false,
          hasHead: true,
          staged: 1,
          unstaged: 2,
          untracked: 3,
          conflicted: 4,
          ahead: 5,
          behind: 6,
        },
        {
          path: MAIN.path,
          available: true,
          branch: 'main',
          detached: false,
          hasHead: true,
          staged: 0,
          unstaged: 0,
          untracked: 0,
          conflicted: 0,
          ahead: 0,
          behind: 0,
        },
      ],
    });
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(statusMock).toHaveBeenCalledTimes(2);
    for (const call of statusMock.mock.calls) {
      expect(call[1]).toMatchObject({ env: effectiveEnv, lightweight: true });
    }
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });

  it('never probes paths outside the listing or unreadable checkouts', async () => {
    const unreadable = path.join(ROOT, '.qwen', 'worktrees', 'missing');
    listMock.mockResolvedValue([MAIN, LINKED, { ...LINKED, path: unreadable }]);
    const app = mount([runtime('primary', ROOT)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/statuses')
      .send({ paths: [unreadable, '/not/a/worktree', LINKED.path] });

    expect(response.status).toBe(200);
    expect(response.body.items).toEqual([
      { path: unreadable, available: false },
      { path: '/not/a/worktree', available: false },
      {
        path: LINKED.path,
        available: true,
        branch: 'qwen/swift-fox',
        detached: false,
        hasHead: true,
        staged: 0,
        unstaged: 0,
        untracked: 0,
        conflicted: 0,
        ahead: 0,
        behind: 0,
      },
    ]);
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(statusMock).toHaveBeenCalledTimes(1);
    expect(statusMock).toHaveBeenCalledWith(LINKED.path, expect.anything());
  });

  it('isolates a per-item probe failure from the rest of the batch', async () => {
    statusMock.mockImplementation(async (cwd) => {
      if (cwd === LINKED.path) throw new Error('git exploded');
      return null;
    });
    const app = mount([runtime('primary', ROOT)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/statuses')
      .send({ paths: [LINKED.path, MAIN.path] });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      v: 1,
      items: [
        { path: LINKED.path, error: 'status_unavailable' },
        { path: MAIN.path, available: false },
      ],
    });
  });

  it('rejects malformed or oversized path lists without touching git', async () => {
    const app = mount([runtime('primary', ROOT)]);
    for (const body of [
      {},
      { paths: 'not-an-array' },
      { paths: [123] },
      { paths: [''] },
      {
        paths: Array.from(
          { length: MAX_WORKTREE_STATUS_BATCH_PATHS + 1 },
          (_, index) => `/p/${index}`,
        ),
      },
    ]) {
      const response = await request(app)
        .post('/workspaces/primary/git/worktrees/statuses')
        .send(body);
      expect(response.status).toBe(400);
    }
    expect(listMock).not.toHaveBeenCalled();
    expect(statusMock).not.toHaveBeenCalled();
  });

  it('bounds probe concurrency while sharing one listing', async () => {
    const entries = Array.from({ length: 24 }, (_, index) => {
      const entryPath = path.join(ROOT, '.qwen', 'worktrees', `wt-${index}`);
      writeGitfile(entryPath);
      return { ...LINKED, path: entryPath };
    });
    listMock.mockResolvedValue(entries);
    let active = 0;
    let maxActive = 0;
    statusMock.mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return CLEAN;
    });
    const app = mount([runtime('primary', ROOT)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/statuses')
      .send({ paths: entries.map((entry) => entry.path) });

    expect(response.status).toBe(200);
    expect(response.body.items).toHaveLength(entries.length);
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(WORKTREE_STATUS_PROBE_CONCURRENCY);
  });

  it('uses the lightweight status probe for the single-path route too', async () => {
    listMock.mockResolvedValue([MAIN, LINKED]);
    const { rt, effectiveEnv } = runtimeWithOwnEnv();
    const app = mount([rt]);

    const response = await request(app).get(
      `/workspaces/primary/git/worktrees/status?path=${encodeURIComponent(LINKED.path)}`,
    );

    expect(response.status).toBe(200);
    expect(response.body.available).toBe(true);
    expect(statusMock).toHaveBeenCalledWith(LINKED.path, {
      env: effectiveEnv,
      lightweight: true,
    });
  });

  it('answers runtime-unavailable when the generation closes mid-flight', async () => {
    const assertOpen = vi
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementation(() => {
        throw Object.assign(new Error('generation closed'), {
          code: 'workspace_generation_closed',
        });
      });
    const guarded = {
      ...runtime('primary', ROOT),
      generationGuard: { assertOpen },
    } as unknown as WorkspaceRuntime;
    const app = mount([guarded]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/statuses')
      .send({ paths: [LINKED.path] });

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('workspace_runtime_unavailable');
    expect(response.body.items).toBeUndefined();
  });
});
