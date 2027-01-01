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
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceQualifiedGitWorktreeRoutes } from './workspace-git-worktrees.js';

const tmpRoots: string[] = [];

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

function makeRepo(): { repo: string; linked: string } {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-batch-real-')),
  );
  tmpRoots.push(root);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.hooksPath', path.join(repo, '.git', 'hooks'));
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  const linked = path.join(root, 'swift-fox');
  git(repo, 'worktree', 'add', '-q', linked, '-b', 'qwen/swift-fox');
  return { repo, linked };
}

function runtime(workspaceCwd: string): WorkspaceRuntime {
  return {
    workspaceId: 'primary',
    workspaceCwd,
    primary: true,
    trusted: true,
    sessionRuntimeBaseDir: path.join(workspaceCwd, '..', '.session-runtime'),
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: process.env },
    bridge: {
      publishWorkspaceEvent: vi.fn(),
      listWorkspaceSessions: () => [],
    } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}

function mount(workspaceCwd: string) {
  const app = express();
  app.use(express.json());
  registerWorkspaceQualifiedGitWorktreeRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry([runtime(workspaceCwd)]),
    sendBridgeError,
    mutate:
      () =>
      (_req: unknown, _res: unknown, next: () => void): void =>
        next(),
  });
  return app;
}

afterEach(() => {
  for (const root of tmpRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('workspace git worktree batch status route against real git', () => {
  it('reports main and linked worktrees from one listing, unavailable for unknown paths', async () => {
    const { repo, linked } = makeRepo();
    fs.writeFileSync(path.join(linked, 'a.txt'), 'dirty\n');
    const app = mount(repo);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/statuses')
      .send({ paths: [repo, linked, '/not/a/worktree'] });

    expect(response.status).toBe(200);
    expect(response.body.v).toBe(1);
    expect(response.body.items).toEqual([
      expect.objectContaining({
        path: repo,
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
      }),
      expect.objectContaining({
        path: linked,
        available: true,
        branch: 'qwen/swift-fox',
        detached: false,
        hasHead: true,
        staged: 0,
        unstaged: 1,
        untracked: 0,
        conflicted: 0,
        ahead: 0,
        behind: 0,
      }),
      { path: '/not/a/worktree', available: false },
    ]);
  });
});
