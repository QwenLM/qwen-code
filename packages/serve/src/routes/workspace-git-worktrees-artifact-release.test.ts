/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceQualifiedGitWorktreeRoutes } from './workspace-git-worktrees.js';

const roots: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
  });
}

function makeRepo(): { repo: string; worktree: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-release-'));
  roots.push(root);
  const repo = path.join(root, 'repo');
  const worktree = path.join(root, 'worktree');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'dist/\npackages/*/dist/\n');
  fs.mkdirSync(path.join(repo, 'packages'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src.ts'), 'source\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'worktree', 'add', '-q', worktree, '-b', 'qwen/release');
  return { repo, worktree };
}

function runtime(
  repo: string,
  guard = createWorkspaceGenerationGuard(),
): WorkspaceRuntime {
  return {
    workspaceId: 'primary',
    workspaceCwd: repo,
    primary: true,
    trusted: true,
    sessionRuntimeBaseDir: path.join(repo, '.session-runtime'),
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: {
        ...process.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_SYSTEM: '/dev/null',
      },
    },
    bridge: {
      publishWorkspaceEvent: vi.fn(),
      listWorkspaceSessions: () => [],
    } as unknown as AcpSessionBridge,
    generationGuard: guard,
  } as unknown as WorkspaceRuntime;
}

function mount(rt: WorkspaceRuntime) {
  const app = express();
  app.use(express.json());
  registerWorkspaceQualifiedGitWorktreeRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry([rt]),
    sendBridgeError,
    mutate:
      () =>
      (_req: unknown, _res: unknown, next: () => void): void =>
        next(),
  });
  return app;
}

function setupOutputs(worktree: string): void {
  fs.mkdirSync(path.join(worktree, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'dist', 'app.js'), 'build\n');
  fs.mkdirSync(path.join(worktree, 'packages', 'app', 'dist'), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(worktree, 'packages', 'app', 'dist', 'chunk.js'),
    'chunk\n',
  );
  fs.mkdirSync(path.join(worktree, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(
    path.join(worktree, 'node_modules', 'pkg', 'index.js'),
    'dependency\n',
  );
  fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'src', 'user.txt'), 'keep\n');
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('workspace git worktree artifact release routes', () => {
  it('previews only ignored dist outputs without mutation (R1)', async () => {
    const { repo, worktree } = makeRepo();
    setupOutputs(worktree);
    const app = mount(runtime(repo));
    const before = fs.readFileSync(path.join(worktree, 'dist', 'app.js'));

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });

    expect(response.status).toBe(200);
    expect(response.body.blocked).toBe(false);
    expect(response.body.paths).toEqual(['dist', 'packages/app/dist']);
    expect(response.body.skipped).toEqual([]);
    expect(response.body.beforeBytes).toBeGreaterThan(0);
    expect(response.body.afterBytes).toBe(response.body.beforeBytes);
    expect(response.body.releasedBytes).toBe(0);
    expect(response.body.planId).toEqual(expect.any(String));
    expect(fs.readFileSync(path.join(worktree, 'dist', 'app.js'))).toEqual(
      before,
    );
    expect(fs.existsSync(path.join(worktree, 'node_modules'))).toBe(true);
    expect(fs.existsSync(path.join(worktree, 'src', 'user.txt'))).toBe(true);
  }, 20_000);

  it('executes a plan and repeated execution is an explicit no-op (R2)', async () => {
    const { repo, worktree } = makeRepo();
    setupOutputs(worktree);
    const app = mount(runtime(repo));
    const preview = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });
    const planId = preview.body.planId as string;

    const executed = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release')
      .send({ path: worktree, planId });

    expect(executed.status).toBe(200);
    expect(executed.body.releasedBytes).toBe(preview.body.beforeBytes);
    expect(executed.body.afterBytes).toBe(0);
    expect(fs.existsSync(path.join(worktree, 'dist'))).toBe(false);
    expect(fs.existsSync(path.join(worktree, 'packages', 'app', 'dist'))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(worktree, 'node_modules'))).toBe(true);
    expect(fs.existsSync(path.join(worktree, 'src', 'user.txt'))).toBe(true);

    const repeated = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release')
      .send({ path: worktree, planId });
    expect(repeated.status).toBe(200);
    expect(repeated.body.releasedBytes).toBe(0);
    expect(repeated.body.afterBytes).toBe(0);
  }, 20_000);

  it('rejects a changed plan before deleting output (R2)', async () => {
    const { repo, worktree } = makeRepo();
    setupOutputs(worktree);
    const app = mount(runtime(repo));
    const preview = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });
    fs.appendFileSync(path.join(worktree, 'dist', 'app.js'), 'changed\n');

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release')
      .send({ path: worktree, planId: preview.body.planId });

    expect(response.status).toBe(409);
    expect(response.body.blockReason).toBe('release_plan_stale');
    expect(fs.existsSync(path.join(worktree, 'dist', 'app.js'))).toBe(true);
  }, 20_000);

  it('skips tracked dist and refuses symlinked output (R1/R3)', async () => {
    const { repo, worktree } = makeRepo();
    setupOutputs(worktree);
    fs.writeFileSync(path.join(worktree, 'dist', 'tracked.js'), 'tracked\n');
    git(worktree, 'add', '-f', 'dist/tracked.js');
    const app = mount(runtime(repo));

    const tracked = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });
    expect(tracked.status).toBe(200);
    expect(tracked.body.paths).toEqual(['packages/app/dist']);
    expect(tracked.body.skipped).toContainEqual({
      path: 'dist',
      reason: 'tracked',
    });

    fs.rmSync(path.join(worktree, 'dist'), { recursive: true, force: true });
    fs.symlinkSync(path.join(worktree, 'src'), path.join(worktree, 'dist'));
    const symlinked = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });
    expect(symlinked.status).toBe(409);
    expect(symlinked.body.blockReason).toBe('artifact_symlink');
    expect(fs.existsSync(path.join(worktree, 'src', 'user.txt'))).toBe(true);
  }, 20_000);

  it('rejects active sessions, locks, pending operations, and closed generations (R3)', async () => {
    const { repo, worktree } = makeRepo();
    setupOutputs(worktree);
    const guard = createWorkspaceGenerationGuard();
    const rt = runtime(repo, guard);
    const active = {
      sessionId: 'session-1',
      worktree: { path: worktree },
    };
    (
      rt.bridge as unknown as { listWorkspaceSessions: () => unknown[] }
    ).listWorkspaceSessions = () => [active];
    const app = mount(rt);

    const sessionResponse = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });
    expect(sessionResponse.status).toBe(409);
    expect(sessionResponse.body.blockReason).toBe('worktree_session_active');

    (
      rt.bridge as unknown as { listWorkspaceSessions: () => unknown[] }
    ).listWorkspaceSessions = () => [];
    const gitDir = path.resolve(
      worktree,
      git(worktree, 'rev-parse', '--git-dir').trim(),
    );
    fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), 'deadbeef\n');
    const operationResponse = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });
    expect(operationResponse.status).toBe(409);
    expect(operationResponse.body.blockReason).toBe(
      'worktree_operation_in_progress',
    );
    fs.rmSync(path.join(gitDir, 'MERGE_HEAD'));
    git(repo, 'worktree', 'lock', worktree);
    const lockResponse = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });
    expect(lockResponse.status).toBe(409);
    expect(lockResponse.body.blockReason).toBe('worktree_locked');

    guard.close();
    const closedResponse = await request(app)
      .post('/workspaces/primary/git/worktrees/artifacts/release/preview')
      .send({ path: worktree });
    expect(closedResponse.status).toBe(503);
    expect(closedResponse.body.code).toBe('workspace_runtime_unavailable');
  }, 20_000);
});
