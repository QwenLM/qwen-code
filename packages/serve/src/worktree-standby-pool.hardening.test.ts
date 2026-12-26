/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GitWorktreeService,
  isStandbyWorktreeName,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { registerSessionRoutes } from './routes/session.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
} from './workspace-registry.js';
import {
  WorktreeStandbyPool,
  WorktreeStandbyPoolManager,
} from './worktree-standby-pool.js';

const tempDirs: string[] = [];
const poolsToDispose: Array<{ dispose: () => Promise<void> }> = [];
const restoreModes: Array<{ target: string; mode: number }> = [];

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function createGitRepo(): Promise<{
  repoDir: string;
  initialHead: string;
}> {
  const rawDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-standby-harden-'),
  );
  const repoDir = await fs.realpath(rawDir);
  tempDirs.push(repoDir);
  gitSync(repoDir, ['init', '-b', 'main']);
  gitSync(repoDir, ['config', 'user.email', 'test@example.com']);
  gitSync(repoDir, ['config', 'user.name', 'Test User']);
  await fs.writeFile(path.join(repoDir, 'README.md'), 'hello\n', 'utf8');
  gitSync(repoDir, ['add', 'README.md']);
  gitSync(repoDir, ['commit', '-m', 'init']);
  const initialHead = gitSync(repoDir, ['rev-parse', 'HEAD']);
  return { repoDir, initialHead };
}

async function readExclude(repoDir: string): Promise<string> {
  return fs
    .readFile(path.join(repoDir, '.git', 'info', 'exclude'), 'utf8')
    .catch(() => '');
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const { target, mode } of restoreModes.splice(0).reverse()) {
    await fs.chmod(target, mode).catch(() => undefined);
  }
  for (const pool of poolsToDispose.splice(0)) {
    await pool.dispose().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('WorktreeStandbyPool hardening', () => {
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'cleans up an orphaned destination when git worktree move dies after renaming the directory',
    async () => {
      const { repoDir } = await createGitRepo();
      let blockWarm = false;
      const pool = new WorktreeStandbyPool(repoDir, {
        size: 1,
        worktreeRoot: '.trees',
        isOverloaded: () => blockWarm,
      });
      poolsToDispose.push(pool);
      await pool.warm();
      expect(pool.readyCount).toBe(1);
      blockWarm = true;

      const worktreesDir = path.join(repoDir, '.trees');
      const standbyName = (await fs.readdir(worktreesDir)).find(
        isStandbyWorktreeName,
      );
      expect(standbyName).toBeDefined();
      const dotGitContent = await fs.readFile(
        path.join(worktreesDir, standbyName!, '.git'),
        'utf8',
      );
      const adminDirMatch = /^gitdir:\s*(.+)$/m.exec(dotGitContent);
      expect(adminDirMatch).not.toBeNull();
      const adminDir = path.resolve(
        path.join(worktreesDir, standbyName!),
        adminDirMatch![1].trim(),
      );
      const gitdirFile = path.join(adminDir, 'gitdir');
      await fs.chmod(gitdirFile, 0o444);
      restoreModes.push({ target: gitdirFile, mode: 0o644 });

      const claimed = await pool.claim({
        slug: 'partial-move',
        baseBranch: 'main',
        detached: true,
      });
      expect(claimed).toBeNull();

      const finalPath = path.join(worktreesDir, 'partial-move');
      await expect(fs.access(finalPath)).rejects.toThrow();
      const listed = gitSync(repoDir, ['worktree', 'list', '--porcelain']);
      expect(listed).not.toContain('.standby-');
      expect(listed).not.toContain('prunable');
      const exclude = await readExclude(repoDir);
      expect(exclude).not.toContain('/.trees/.standby-');
      expect(exclude).not.toContain('/.trees/partial-move/');

      // Fail-open guarantee: the user slug must not stay blocked for cold create.
      const coldService = new GitWorktreeService(repoDir, {
        worktreeRoot: '.trees',
      });
      const coldResult = await coldService.createUserWorktree(
        'partial-move',
        'main',
        { detached: true },
      );
      expect(coldResult.success).toBe(true);
      expect(coldResult.worktree?.path).toBe(finalPath);
    },
  );

  it('never removes an unrelated directory that appears at finalPath right before git worktree move', async () => {
    const { repoDir } = await createGitRepo();
    let blockWarm = false;
    const pool = new WorktreeStandbyPool(repoDir, {
      size: 1,
      isOverloaded: () => blockWarm,
    });
    poolsToDispose.push(pool);
    await pool.warm();
    expect(pool.readyCount).toBe(1);
    blockWarm = true;

    const finalPath = path.join(repoDir, '.qwen', 'worktrees', 'raced-slug');
    const sentinelFile = path.join(finalPath, 'user-owned.txt');
    const realEnsure = GitWorktreeService.prototype.ensureWorktreesGitignored;
    vi.spyOn(
      GitWorktreeService.prototype,
      'ensureWorktreesGitignored',
    ).mockImplementationOnce(async function (
      this: GitWorktreeService,
      slug?: string,
    ) {
      const added = await realEnsure.call(this, slug);
      await fs.mkdir(finalPath, { recursive: true });
      await fs.writeFile(sentinelFile, 'keep me\n', 'utf8');
      return added;
    });

    const claimed = await pool.claim({
      slug: 'raced-slug',
      baseBranch: 'main',
      detached: true,
    });
    expect(claimed).toBeNull();
    expect(await fs.readFile(sentinelFile, 'utf8')).toBe('keep me\n');
    expect(await fs.readdir(finalPath)).toEqual(['user-owned.txt']);
    const remainingStandbys = (
      await fs.readdir(path.join(repoDir, '.qwen', 'worktrees'))
    ).filter(isStandbyWorktreeName);
    expect(remainingStandbys).toHaveLength(0);
    expect(gitSync(repoDir, ['worktree', 'list', '--porcelain'])).not.toContain(
      '.standby-',
    );
  });

  it('skips post-cold-create warm and rolls back when a workspace is removed mid-create', async () => {
    const { repoDir } = await createGitRepo();
    const runtimeBaseDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-standby-removed-'),
    );
    tempDirs.push(runtimeBaseDir);

    const manager = new WorktreeStandbyPoolManager({ size: 1 });
    poolsToDispose.push({ dispose: () => manager.disposeAll() });
    const generationGuard = createWorkspaceGenerationGuard();

    const fakeBridge = {
      listWorkspaceSessions: () => [],
      spawnOrAttach: vi.fn(),
      changeSessionCwd: vi.fn(),
      setSessionWorktree: vi.fn(),
    };
    const workspaceRegistry = createWorkspaceRegistry([
      {
        workspaceId: 'primary',
        workspaceCwd: repoDir,
        sessionRuntimeBaseDir: runtimeBaseDir,
        primary: true,
        trusted: true,
        generationGuard,
        env: { mode: 'parent-process', overlayKeys: [] },
        bridge: fakeBridge as never,
        workspaceService: {} as never,
        routeFileSystemFactory: { sshWorkspace: false } as never,
        clientMcpSenderRegistry: {} as never,
      },
    ]);

    const app = express();
    app.use(express.json());
    registerSessionRoutes(app, {
      boundWorkspace: repoDir,
      bridge: fakeBridge as never,
      workspaceRegistry,
      archiveCoordinator: {
        runSharedMany: async (_ids, fn) => await fn(),
      } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
      mutate: () => (_req, _res, next) => next(),
      sendBridgeError: (res, err) => {
        res.status(503).json({
          error: err instanceof Error ? err.message : String(err),
        });
      },
      worktreeStandbyPools: manager,
      sessionShellCommandEnabled: false,
      languageCodes: ['en'],
    });

    const realCreate = GitWorktreeService.prototype.createUserWorktree;
    let markInsideCreate!: () => void;
    const insideCreate = new Promise<void>((resolve) => {
      markInsideCreate = resolve;
    });
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    vi.spyOn(
      GitWorktreeService.prototype,
      'createUserWorktree',
    ).mockImplementationOnce(async function (
      this: GitWorktreeService,
      ...args: Parameters<GitWorktreeService['createUserWorktree']>
    ) {
      const result = await realCreate.apply(this, args);
      markInsideCreate();
      await createGate;
      return result;
    });

    const warmSpy = vi.spyOn(manager, 'warmForWorkspace');
    const responsePromise = request(app)
      .post('/session')
      .send({ worktree: { slug: 'mid-remove' } })
      .then((res) => res);

    await insideCreate;
    generationGuard.close();
    await manager.disposeWorkspace(repoDir);
    releaseCreate();

    const response = await responsePromise;
    expect(response.status).toBe(503);
    expect(warmSpy).not.toHaveBeenCalled();
    expect(manager.getPool(repoDir)).toBeUndefined();
    expect(fakeBridge.spawnOrAttach).not.toHaveBeenCalled();

    const wtDir = path.join(repoDir, '.qwen', 'worktrees');
    const entries = await fs.readdir(wtDir).catch(() => []);
    expect(entries.filter(isStandbyWorktreeName)).toHaveLength(0);
    expect(entries).not.toContain('mid-remove');
  });

  it('cancels a parked warmForWorkspace and awaits in-flight disposal on repeat disposeWorkspace', async () => {
    const { repoDir } = await createGitRepo();
    const manager = new WorktreeStandbyPoolManager({ size: 1 });
    poolsToDispose.push({ dispose: () => manager.disposeAll() });
    await manager.warmForWorkspace(repoDir);
    expect(manager.getPool(repoDir)?.readyCount).toBe(1);

    let releaseDispose!: () => void;
    const disposeGate = new Promise<void>((resolve) => {
      releaseDispose = resolve;
    });
    const originalDispose = WorktreeStandbyPool.prototype.dispose;
    const disposeSpy = vi
      .spyOn(WorktreeStandbyPool.prototype, 'dispose')
      .mockImplementation(function (this: WorktreeStandbyPool) {
        return disposeGate.then(() => originalDispose.call(this));
      });

    const disposing = manager.disposeWorkspace(repoDir);
    const parkedWarm = manager.warmForWorkspace(repoDir);
    let secondDisposeSettled = false;
    const secondDispose = manager.disposeWorkspace(repoDir).then(() => {
      secondDisposeSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(secondDisposeSettled).toBe(false);

    releaseDispose();
    await Promise.all([disposing, parkedWarm, secondDispose]);
    disposeSpy.mockRestore();

    expect(secondDisposeSettled).toBe(true);
    expect(manager.getPool(repoDir)).toBeUndefined();
    const remaining = (
      await fs.readdir(path.join(repoDir, '.qwen', 'worktrees'))
    ).filter(isStandbyWorktreeName);
    expect(remaining).toHaveLength(0);
  });
});
