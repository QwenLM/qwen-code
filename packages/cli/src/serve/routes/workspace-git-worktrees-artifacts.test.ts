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
import type { DaemonGitWorktree } from '@qwen-code/sdk/daemon';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { detectWorktreeArtifactMarkers } from './workspace-git-worktrees-artifacts.js';
import { registerWorkspaceQualifiedGitWorktreeRoutes } from './workspace-git-worktrees.js';

const tmpRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpRoots.push(dir);
  return dir;
}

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

function makeRepo(slugs: string[]): { repo: string; worktrees: string[] } {
  const root = makeTempDir('qwen-wt-artifacts-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.hooksPath', path.join(repo, '.git', 'hooks'));
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');

  const worktrees = slugs.map((slug) => {
    const target = path.join(repo, '.qwen', 'worktrees', slug);
    git(repo, 'worktree', 'add', '-q', target, '-b', `qwen/${slug}`);
    return target;
  });
  return { repo, worktrees };
}

function makeRuntime(workspaceCwd: string): WorkspaceRuntime {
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

function mount(runtime: WorkspaceRuntime) {
  const app = express();
  app.use(express.json());
  registerWorkspaceQualifiedGitWorktreeRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry([runtime]),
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

describe('detectWorktreeArtifactMarkers', () => {
  it('detects node_modules and dist at the worktree root independently', async () => {
    const base = makeTempDir('qwen-wt-markers-');

    const neither = path.join(base, 'neither');
    fs.mkdirSync(neither);
    await expect(detectWorktreeArtifactMarkers(neither)).resolves.toEqual({
      hasNodeModules: false,
      hasDist: false,
    });

    const nodeModulesOnly = path.join(base, 'node-modules-only');
    fs.mkdirSync(path.join(nodeModulesOnly, 'node_modules'), {
      recursive: true,
    });
    await expect(
      detectWorktreeArtifactMarkers(nodeModulesOnly),
    ).resolves.toEqual({
      hasNodeModules: true,
      hasDist: false,
    });

    const distOnly = path.join(base, 'dist-only');
    fs.mkdirSync(path.join(distOnly, 'dist'), { recursive: true });
    await expect(detectWorktreeArtifactMarkers(distOnly)).resolves.toEqual({
      hasNodeModules: false,
      hasDist: true,
    });

    const both = path.join(base, 'both');
    fs.mkdirSync(path.join(both, 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(both, 'dist'), { recursive: true });
    await expect(detectWorktreeArtifactMarkers(both)).resolves.toEqual({
      hasNodeModules: true,
      hasDist: true,
    });

    // Only root-level entries count; nested artifacts are not walked.
    const nestedOnly = path.join(base, 'nested-only');
    fs.mkdirSync(path.join(nestedOnly, 'packages', 'app', 'dist'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(nestedOnly, 'packages', 'app', 'node_modules'), {
      recursive: true,
    });
    await expect(detectWorktreeArtifactMarkers(nestedOnly)).resolves.toEqual({
      hasNodeModules: false,
      hasDist: false,
    });
  });

  it('fails open to false when the worktree path is missing', async () => {
    const base = makeTempDir('qwen-wt-markers-missing-');
    await expect(
      detectWorktreeArtifactMarkers(path.join(base, 'does-not-exist')),
    ).resolves.toEqual({ hasNodeModules: false, hasDist: false });
  });
});

describe('GET /workspaces/:workspace/git/worktrees artifact markers', () => {
  it('exposes markers for linked worktrees and skips main, bare, and prunable entries', async () => {
    const { repo, worktrees } = makeRepo([
      'wt-artifacts',
      'wt-plain',
      'wt-gone',
    ]);
    const [artifactsWt, plainWt, goneWt] = worktrees as [
      string,
      string,
      string,
    ];
    fs.mkdirSync(path.join(artifactsWt, 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(artifactsWt, 'dist'), { recursive: true });
    // Remove the directory and its admin gitdir reference so git marks the
    // entry prunable and the route skips probing it.
    fs.rmSync(goneWt, { recursive: true, force: true });

    const app = mount(makeRuntime(repo));
    const response = await request(app).get(
      '/workspaces/primary/git/worktrees',
    );
    expect(response.status).toBe(200);
    const items = response.body.worktrees as DaemonGitWorktree[];
    const byPath = new Map(items.map((item) => [item.path, item]));

    const main = items.find((item) => item.isMain)!;
    expect(main.hasNodeModules).toBeUndefined();
    expect(main.hasDist).toBeUndefined();

    expect(byPath.get(artifactsWt)).toMatchObject({
      hasNodeModules: true,
      hasDist: true,
    });
    expect(byPath.get(plainWt)).toMatchObject({
      hasNodeModules: false,
      hasDist: false,
    });

    const gone = byPath.get(goneWt);
    expect(gone).toBeDefined();
    expect(gone?.prunable).toBeDefined();
    expect(gone?.hasNodeModules).toBeUndefined();
    expect(gone?.hasDist).toBeUndefined();
  }, 20_000);
});
