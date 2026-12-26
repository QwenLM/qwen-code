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
  STANDBY_WORKTREE_PREFIX,
  isStandbyWorktreeName,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { registerSessionRoutes } from './routes/session.js';
import { registerWorkspaceQualifiedGitWorktreeRoutes } from './routes/workspace-git-worktrees.js';
import { createWorkspaceRegistry } from './workspace-registry.js';
import {
  WorktreeStandbyPool,
  WorktreeStandbyPoolManager,
} from './worktree-standby-pool.js';

const tempDirs: string[] = [];
const poolsToDispose: Array<{ dispose: () => Promise<void> }> = [];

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
  const rawDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-standby-pool-'));
  const repoDir = await fs.realpath(rawDir);
  tempDirs.push(repoDir);
  gitSync(repoDir, ['init', '-b', 'main']);
  gitSync(repoDir, ['config', 'user.email', 'test@example.com']);
  gitSync(repoDir, ['config', 'user.name', 'Test User']);
  await fs.writeFile(path.join(repoDir, 'file.txt'), 'v1\n', 'utf8');
  gitSync(repoDir, ['add', 'file.txt']);
  gitSync(repoDir, ['commit', '-m', 'initial']);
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
  for (const pool of poolsToDispose.splice(0, poolsToDispose.length)) {
    await pool.dispose().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('WorktreeStandbyPool', () => {
  it('stays lazy until warm() is called and respects size: 0 disable', async () => {
    const { repoDir } = await createGitRepo();
    const disabled = new WorktreeStandbyPool(repoDir, { size: 0 });
    poolsToDispose.push(disabled);
    await disabled.warm();
    expect(disabled.readyCount).toBe(0);
    expect(await disabled.claim({ slug: 'nope' })).toBeNull();

    const pool = new WorktreeStandbyPool(repoDir, { size: 1 });
    poolsToDispose.push(pool);
    expect(pool.readyCount).toBe(0);
    await expect(
      fs.access(path.join(repoDir, '.qwen', 'worktrees')),
    ).rejects.toThrow();
  });

  it('pre-warms detached standby, claims onto a new worktree-<slug> branch, and moves atomically', async () => {
    const { repoDir, initialHead } = await createGitRepo();
    const pool = new WorktreeStandbyPool(repoDir, { size: 1 });
    poolsToDispose.push(pool);

    await pool.warm();
    expect(pool.readyCount).toBe(1);

    // Standby directory must not dirty main repo git status or occupy user branch names.
    expect(gitSync(repoDir, ['status', '--porcelain'])).toBe('');
    expect(gitSync(repoDir, ['branch', '--list', 'worktree-*'])).toBe('');

    const claimed = await pool.claim({
      slug: 'task-one',
      baseBranch: 'main',
    });
    expect(claimed).not.toBeNull();
    expect(claimed!.worktree.name).toBe('task-one');
    expect(claimed!.worktree.branch).toBe('worktree-task-one');
    expect(claimed!.worktree.path).toBe(
      path.join(repoDir, '.qwen', 'worktrees', 'task-one'),
    );

    expect(gitSync(claimed!.worktree.path, ['rev-parse', 'HEAD'])).toBe(
      initialHead,
    );
    expect(
      gitSync(claimed!.worktree.path, ['rev-parse', '--abbrev-ref', 'HEAD']),
    ).toBe('worktree-task-one');
    const wtService = new GitWorktreeService(repoDir);
    expect(
      await wtService.isRegisteredLinkedWorktree(claimed!.worktree.path),
    ).toBe(true);

    // Claiming schedules background replenishment.
    await pool.warm();
    expect(pool.readyCount).toBe(1);
  });

  it('syncs standby checkout to an advanced HEAD commit in both named-branch and detached modes', async () => {
    const { repoDir } = await createGitRepo();
    const pool = new WorktreeStandbyPool(repoDir, { size: 2 });
    poolsToDispose.push(pool);

    await pool.warm();
    expect(pool.readyCount).toBe(2);

    // Advance main after standbys were created.
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'v2\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'added.txt'), 'new\n', 'utf8');
    gitSync(repoDir, ['add', 'file.txt', 'added.txt']);
    gitSync(repoDir, ['commit', '-m', 'advance']);
    const headV2 = gitSync(repoDir, ['rev-parse', 'HEAD']);

    const named = await pool.claim({
      slug: 'sync-named',
      baseCommit: headV2,
    });
    expect(named).not.toBeNull();
    expect(gitSync(named!.worktree.path, ['rev-parse', 'HEAD'])).toBe(headV2);
    expect(
      await fs.readFile(path.join(named!.worktree.path, 'file.txt'), 'utf8'),
    ).toBe('v2\n');
    expect(
      await fs.readFile(path.join(named!.worktree.path, 'added.txt'), 'utf8'),
    ).toBe('new\n');
    expect(gitSync(named!.worktree.path, ['status', '--porcelain'])).toBe('');

    const detached = await pool.claim({
      slug: 'sync-detached',
      baseCommit: headV2,
      detached: true,
    });
    expect(detached).not.toBeNull();
    expect(detached!.worktree.branch).toBe('');
    expect(gitSync(detached!.worktree.path, ['rev-parse', 'HEAD'])).toBe(
      headV2,
    );
    expect(
      await fs.readFile(path.join(detached!.worktree.path, 'file.txt'), 'utf8'),
    ).toBe('v2\n');
    expect(gitSync(detached!.worktree.path, ['status', '--porcelain'])).toBe(
      '',
    );
  });

  it('refuses to overwrite an existing branch or directory while preserving the healthy standby', async () => {
    const { repoDir } = await createGitRepo();
    // Pre-create branch `worktree-occupied` with a unique commit.
    gitSync(repoDir, ['checkout', '-b', 'worktree-occupied']);
    await fs.writeFile(path.join(repoDir, 'unique.txt'), 'keep-me\n', 'utf8');
    gitSync(repoDir, ['add', 'unique.txt']);
    gitSync(repoDir, ['commit', '-m', 'unique commit']);
    const uniqueHead = gitSync(repoDir, ['rev-parse', 'HEAD']);
    gitSync(repoDir, ['checkout', 'main']);

    const pool = new WorktreeStandbyPool(repoDir, { size: 1 });
    poolsToDispose.push(pool);
    await pool.warm();
    expect(pool.readyCount).toBe(1);

    // Existing branch must be rejected without clobbering or wasting the standby.
    expect(await pool.claim({ slug: 'occupied' })).toBeNull();
    expect(gitSync(repoDir, ['rev-parse', 'worktree-occupied'])).toBe(
      uniqueHead,
    );
    expect(pool.readyCount).toBe(1);

    // Existing target directory must also be rejected without clobbering.
    const existingDir = path.join(repoDir, '.qwen', 'worktrees', 'taken-dir');
    await fs.mkdir(existingDir, { recursive: true });
    await fs.writeFile(path.join(existingDir, 'marker.txt'), 'intact', 'utf8');

    expect(await pool.claim({ slug: 'taken-dir' })).toBeNull();
    expect(
      await fs.readFile(path.join(existingDir, 'marker.txt'), 'utf8'),
    ).toBe('intact');
    expect(pool.readyCount).toBe(1);
  });

  it('serializes concurrent claims so only one caller receives a single standby', async () => {
    const { repoDir } = await createGitRepo();
    const pool = new WorktreeStandbyPool(repoDir, { size: 1 });
    poolsToDispose.push(pool);
    await pool.warm();
    expect(pool.readyCount).toBe(1);

    const [r1, r2] = await Promise.all([
      pool.claim({ slug: 'concurrent-a' }),
      pool.claim({ slug: 'concurrent-b' }),
    ]);
    const hits = [r1, r2].filter((r) => r !== null);
    const misses = [r1, r2].filter((r) => r === null);
    expect(hits).toHaveLength(1);
    expect(misses).toHaveLength(1);
    expect(gitSync(hits[0]!.worktree.path, ['status', '--porcelain'])).toBe('');
  });

  it('cleans up damaged standby checkouts and fails open so createUserWorktree succeeds', async () => {
    const { repoDir } = await createGitRepo();
    const pool = new WorktreeStandbyPool(repoDir, { size: 1 });
    poolsToDispose.push(pool);
    await pool.warm();

    const worktreesDir = path.join(repoDir, '.qwen', 'worktrees');
    const standbyNames = (await fs.readdir(worktreesDir)).filter(
      isStandbyWorktreeName,
    );
    expect(standbyNames).toHaveLength(1);
    const standbyPath = path.join(worktreesDir, standbyNames[0]!);

    // Dirty the standby checkout so claim rejects it.
    await fs.writeFile(path.join(standbyPath, 'dirty.tmp'), 'oops', 'utf8');

    const claimed = await pool.claim({ slug: 'fallback-slug' });
    expect(claimed).toBeNull();

    // Damaged standby path must have been removed.
    await expect(fs.access(standbyPath)).rejects.toThrow();

    // Cold fallback succeeds cleanly for the same slug.
    const service = new GitWorktreeService(repoDir);
    const cold = await service.createUserWorktree('fallback-slug', 'main');
    expect(cold.success).toBe(true);
    expect(cold.worktree?.branch).toBe('worktree-fallback-slug');
  });

  it('skips warming when overloaded, disk-constrained, or non-git', async () => {
    const { repoDir } = await createGitRepo();
    let overloaded = true;
    const pool = new WorktreeStandbyPool(repoDir, {
      size: 1,
      isOverloaded: () => overloaded,
    });
    poolsToDispose.push(pool);

    await pool.warm();
    expect(pool.readyCount).toBe(0);

    overloaded = false;
    await pool.warm();
    expect(pool.readyCount).toBe(1);
    await pool.dispose();

    const diskPool = new WorktreeStandbyPool(repoDir, {
      size: 1,
      isDiskConstrained: () => true,
    });
    poolsToDispose.push(diskPool);
    await diskPool.warm();
    expect(diskPool.readyCount).toBe(0);

    const nonGitDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-nongit-'));
    tempDirs.push(nonGitDir);
    const nonGitPool = new WorktreeStandbyPool(nonGitDir, {
      size: 1,
      backoffBaseMs: 60_000,
    });
    poolsToDispose.push(nonGitPool);
    await expect(nonGitPool.warm()).resolves.toBeUndefined();
    expect(nonGitPool.readyCount).toBe(0);
  });

  it('applies symlinkDirectories and carryDirtyState on claimed detached worktrees', async () => {
    const { repoDir } = await createGitRepo();
    await fs.mkdir(path.join(repoDir, 'shared-cache'), { recursive: true });
    await fs.writeFile(
      path.join(repoDir, 'shared-cache', 'item.txt'),
      'cached',
      'utf8',
    );

    const pool = new WorktreeStandbyPool(repoDir, { size: 1 });
    poolsToDispose.push(pool);
    await pool.warm();

    // Introduce tracked modification + untracked file in main checkout after warm.
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'edited-uncommitted\n');
    await fs.writeFile(path.join(repoDir, 'notes.txt'), 'untracked-note\n');

    const claimed = await pool.claim({
      slug: 'carry-test',
      detached: true,
      symlinkDirectories: ['shared-cache'],
      carryDirtyState: true,
    });
    expect(claimed).not.toBeNull();
    expect(claimed!.worktree.branch).toBe('');
    expect(
      await fs.readFile(path.join(claimed!.worktree.path, 'file.txt'), 'utf8'),
    ).toBe('edited-uncommitted\n');
    expect(
      await fs.readFile(path.join(claimed!.worktree.path, 'notes.txt'), 'utf8'),
    ).toBe('untracked-note\n');
    expect(claimed!.carriedPaths).toEqual(
      expect.arrayContaining(['file.txt', 'notes.txt']),
    );
    expect(claimed!.carriedEntries?.length).toBeGreaterThanOrEqual(2);

    const linkStat = await fs.lstat(
      path.join(claimed!.worktree.path, 'shared-cache'),
    );
    expect(linkStat.isSymbolicLink()).toBe(true);
  });

  it('cleans all standby worktrees on dispose() and sweeps leftover .standby-* dirs on first warm()', async () => {
    const { repoDir } = await createGitRepo();
    const worktreesDir = path.join(repoDir, '.qwen', 'worktrees');
    await fs.mkdir(worktreesDir, { recursive: true });

    // Simulate a leftover standby from a crashed daemon.
    const orphanPath = path.join(
      worktreesDir,
      `${STANDBY_WORKTREE_PREFIX}deadbeef`,
    );
    gitSync(repoDir, ['worktree', 'add', '--detach', orphanPath, 'HEAD']);

    const pool = new WorktreeStandbyPool(repoDir, { size: 1 });
    poolsToDispose.push(pool);
    await pool.warm();

    // Orphan should be swept and replaced with a fresh standby.
    await expect(fs.access(orphanPath)).rejects.toThrow();
    const remainingAfterWarm = (await fs.readdir(worktreesDir)).filter(
      isStandbyWorktreeName,
    );
    expect(remainingAfterWarm).toHaveLength(1);

    await pool.dispose();
    const remainingAfterDispose = (await fs.readdir(worktreesDir)).filter(
      isStandbyWorktreeName,
    );
    expect(remainingAfterDispose).toHaveLength(0);
    expect(gitSync(repoDir, ['worktree', 'list', '--porcelain'])).not.toContain(
      STANDBY_WORKTREE_PREFIX,
    );
  });

  it('hides .standby-* worktrees from GET /workspaces/:workspace/git/worktrees', async () => {
    const { repoDir } = await createGitRepo();
    const manager = new WorktreeStandbyPoolManager({ size: 1 });
    poolsToDispose.push({ dispose: () => manager.disposeAll() });
    await manager.warmForWorkspace(repoDir);

    const wtService = new GitWorktreeService(repoDir);
    const normal = await wtService.createUserWorktree('visible-wt', 'main', {
      detached: true,
    });
    expect(normal.success).toBe(true);

    const workspaceRegistry = createWorkspaceRegistry([
      {
        workspaceId: 'primary',
        workspaceCwd: repoDir,
        sessionRuntimeBaseDir: path.join(repoDir, '.qwen'),
        primary: true,
        trusted: true,
        env: { mode: 'parent-process', overlayKeys: [] },
        bridge: {
          listWorkspaceSessions: () => [],
        } as never,
        workspaceService: {} as never,
        routeFileSystemFactory: {} as never,
        clientMcpSenderRegistry: {} as never,
      },
    ]);

    const app = express();
    registerWorkspaceQualifiedGitWorktreeRoutes(app, {
      workspaceRegistry,
      sendBridgeError: (_res, err) => {
        throw err;
      },
      mutate: () => (_req, _res, next) => next(),
    });

    const res = await request(app).get('/workspaces/primary/git/worktrees');
    expect(res.status).toBe(200);
    const paths = (res.body.worktrees as Array<{ path: string }>).map(
      (w) => w.path,
    );
    expect(paths).toContain(normal.worktree!.path);
    expect(paths.some((p) => p.includes(STANDBY_WORKTREE_PREFIX))).toBe(false);

    await manager.disposeWorkspace(repoDir);
    expect(manager.getPool(repoDir)).toBeUndefined();
  });

  it('wires POST /session to fall back on cold miss, warm in background, and claim on the next request', async () => {
    const { repoDir, initialHead } = await createGitRepo();
    const runtimeBaseDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-standby-runtime-'),
    );
    tempDirs.push(runtimeBaseDir);

    const manager = new WorktreeStandbyPoolManager({ size: 1 });
    poolsToDispose.push({ dispose: () => manager.disposeAll() });

    let nextId = 0;
    const fakeBridge = {
      listWorkspaceSessions: () => [],
      spawnOrAttach: vi.fn(
        async (req: {
          workspaceCwd: string;
          initialCwd?: { path: string };
          worktree?: Record<string, unknown>;
        }) => {
          const sessionId = `00000000-0000-4000-8000-${String(++nextId).padStart(12, '0')}`;
          const landed = req.initialCwd?.path
            ? await fs.realpath(req.initialCwd.path)
            : req.workspaceCwd;
          return {
            sessionId,
            clientId: 'test-client',
            attached: false,
            workspaceCwd: req.workspaceCwd,
            currentCwd: landed,
            worktree: req.worktree,
          };
        },
      ),
      changeSessionCwd: vi.fn(async (_id: string, opts: { path: string }) => ({
        newCwd: await fs.realpath(opts.path),
      })),
      setSessionWorktree: vi.fn(),
    };

    const workspaceRegistry = createWorkspaceRegistry([
      {
        workspaceId: 'primary',
        workspaceCwd: repoDir,
        sessionRuntimeBaseDir: runtimeBaseDir,
        primary: true,
        trusted: true,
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
        res.status(500).json({
          error: err instanceof Error ? err.message : String(err),
        });
      },
      worktreeStandbyPools: manager,
      sessionShellCommandEnabled: false,
      languageCodes: ['en'],
    });

    const createSpy = vi.spyOn(
      GitWorktreeService.prototype,
      'createUserWorktree',
    );

    // First POST /session: pool is cold → falls back to createUserWorktree and triggers background warm.
    const first = await request(app)
      .post('/session')
      .send({ worktree: { slug: 'cold-first' } });
    expect(first.status).toBe(200);
    expect(first.body.worktree).toMatchObject({
      slug: 'cold-first',
      branch: '',
      baseCommit: initialHead,
    });
    expect(createSpy).toHaveBeenCalledTimes(1);

    // Wait for background warm triggered after cold create to populate 1 standby.
    // Both undefined and explicit default '.qwen/worktrees' must resolve the same pool.
    const pool = manager.getPool(repoDir);
    expect(pool).toBeDefined();
    expect(manager.getPool(repoDir, '.qwen/worktrees')).toBe(pool);
    await pool!.warm();
    expect(pool!.readyCount).toBe(1);

    // Second POST /session: hits standby pool without invoking createUserWorktree again.
    const second = await request(app)
      .post('/session')
      .send({ worktree: { slug: 'warm-second' } });
    expect(second.status).toBe(200);
    expect(second.body.worktree).toMatchObject({
      slug: 'warm-second',
      branch: '',
      baseCommit: initialHead,
    });
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(
      await new GitWorktreeService(repoDir).isRegisteredLinkedWorktree(
        second.body.worktree.path,
      ),
    ).toBe(true);
  });

  it('skips standby claim and warm for an untrusted workspace', async () => {
    const { repoDir, initialHead } = await createGitRepo();
    const runtimeBaseDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-standby-untrusted-'),
    );
    tempDirs.push(runtimeBaseDir);

    const manager = new WorktreeStandbyPoolManager({ size: 1 });
    poolsToDispose.push({ dispose: () => manager.disposeAll() });
    await manager.warmForWorkspace(repoDir);
    const pool = manager.getPool(repoDir, '.qwen/worktrees');
    expect(pool).toBeDefined();
    expect(pool!.readyCount).toBe(1);

    let nextId = 0;
    const fakeBridge = {
      listWorkspaceSessions: () => [],
      spawnOrAttach: vi.fn(
        async (req: {
          workspaceCwd: string;
          initialCwd?: { path: string };
          worktree?: Record<string, unknown>;
        }) => {
          const sessionId = `00000000-0000-4000-8000-${String(++nextId).padStart(12, '0')}`;
          const landed = req.initialCwd?.path
            ? await fs.realpath(req.initialCwd.path)
            : req.workspaceCwd;
          return {
            sessionId,
            clientId: 'test-client',
            attached: false,
            workspaceCwd: req.workspaceCwd,
            currentCwd: landed,
            worktree: req.worktree,
          };
        },
      ),
      changeSessionCwd: vi.fn(async (_id: string, opts: { path: string }) => ({
        newCwd: await fs.realpath(opts.path),
      })),
      setSessionWorktree: vi.fn(),
    };

    const workspaceRegistry = createWorkspaceRegistry([
      {
        workspaceId: 'primary',
        workspaceCwd: repoDir,
        sessionRuntimeBaseDir: runtimeBaseDir,
        primary: true,
        trusted: false,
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
        res.status(500).json({
          error: err instanceof Error ? err.message : String(err),
        });
      },
      worktreeStandbyPools: manager,
      sessionShellCommandEnabled: false,
      languageCodes: ['en'],
    });

    const createSpy = vi.spyOn(
      GitWorktreeService.prototype,
      'createUserWorktree',
    );
    const response = await request(app)
      .post('/session')
      .send({ worktree: { slug: 'untrusted-cold' } });
    expect(response.status).toBe(200);
    expect(response.body.worktree).toMatchObject({
      slug: 'untrusted-cold',
      baseCommit: initialHead,
    });
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(pool!.readyCount).toBe(1);
  });

  it('tracks custom-root exclude rules across dispose, claim, and post-move failure', async () => {
    const { repoDir } = await createGitRepo();
    const customRoot = path.join(repoDir, '.trees');
    let blockWarm = false;

    const disposePool = new WorktreeStandbyPool(repoDir, {
      size: 1,
      worktreeRoot: '.trees',
      isOverloaded: () => blockWarm,
    });
    poolsToDispose.push(disposePool);
    await disposePool.warm();
    expect(disposePool.readyCount).toBe(1);
    expect(await readExclude(repoDir)).toMatch(
      /\/\.trees\/\.standby-[0-9a-f]{8}\//,
    );
    await disposePool.dispose();
    expect(await readExclude(repoDir)).not.toContain('/.trees/.standby-');

    blockWarm = false;
    const claimPool = new WorktreeStandbyPool(repoDir, {
      size: 1,
      worktreeRoot: '.trees',
      isOverloaded: () => blockWarm,
    });
    poolsToDispose.push(claimPool);
    await claimPool.warm();
    expect(claimPool.readyCount).toBe(1);
    blockWarm = true;
    const claimed = await claimPool.claim({
      slug: 'custom-ok',
      baseBranch: 'main',
    });
    expect(claimed).not.toBeNull();
    const afterClaim = await readExclude(repoDir);
    expect(afterClaim).toContain('/.trees/custom-ok/');
    expect(afterClaim).not.toContain('/.trees/.standby-');

    blockWarm = false;
    const failPool = new WorktreeStandbyPool(repoDir, {
      size: 1,
      worktreeRoot: '.trees',
      isOverloaded: () => blockWarm,
    });
    poolsToDispose.push(failPool);
    await failPool.warm();
    blockWarm = true;
    const carrySpy = vi
      .spyOn(GitWorktreeService.prototype, 'carryDirtyStateToWorktree')
      .mockResolvedValue({ success: false, error: 'simulated conflict' });
    const failed = await failPool.claim({
      slug: 'custom-fail',
      baseBranch: 'main',
      carryDirtyState: true,
      dirtyStateSource: repoDir,
    });
    carrySpy.mockRestore();
    expect(failed).toBeNull();
    const afterFail = await readExclude(repoDir);
    expect(afterFail).not.toContain('/.trees/.standby-');
    expect(afterFail).not.toContain('/.trees/custom-fail/');
    await expect(
      fs.access(path.join(customRoot, 'custom-fail')),
    ).rejects.toThrow();
    expect(gitSync(repoDir, ['status', '--porcelain'])).not.toContain('.trees');
  });

  it('discards a freshly warmed standby when a concurrent claim already refilled the pool', async () => {
    const { repoDir } = await createGitRepo();
    const pool = new WorktreeStandbyPool(repoDir, { size: 1 });
    poolsToDispose.push(pool);

    const realEnsure = GitWorktreeService.prototype.ensureWorktreesGitignored;
    let markReached!: () => void;
    const reached = new Promise<void>((resolve) => {
      markReached = resolve;
    });
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const ensureSpy = vi
      .spyOn(GitWorktreeService.prototype, 'ensureWorktreesGitignored')
      .mockImplementation(async function (
        this: GitWorktreeService,
        slug?: string,
      ) {
        const added = await realEnsure.call(this, slug);
        markReached();
        await gate;
        return added;
      });

    const warming = pool.warm();
    await reached;
    const internals = pool as unknown as {
      entries: Array<Record<string, unknown>>;
    };
    internals.entries.push({
      name: `${STANDBY_WORKTREE_PREFIX}fake0001`,
      path: path.join(repoDir, '.qwen', 'worktrees', '.standby-fake0001'),
      headCommit: 'deadbeef',
      createdAt: Date.now(),
      customExcludeRuleAdded: false,
    });
    releaseGate();
    await warming;
    ensureSpy.mockRestore();

    expect(pool.readyCount).toBe(1);
    const remaining = (
      await fs.readdir(path.join(repoDir, '.qwen', 'worktrees'))
    ).filter(isStandbyWorktreeName);
    expect(remaining).toHaveLength(0);
    expect(await readExclude(repoDir)).not.toContain('.standby-');
  });

  it('waits for an in-flight workspace disposal before replacing the pool', async () => {
    const { repoDir } = await createGitRepo();
    const manager = new WorktreeStandbyPoolManager({ size: 1 });
    poolsToDispose.push({ dispose: () => manager.disposeAll() });
    await manager.warmForWorkspace(repoDir);
    const firstPool = manager.getPool(repoDir);
    expect(firstPool).toBeDefined();
    expect(firstPool!.readyCount).toBe(1);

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
    const warming = manager.warmForWorkspace(repoDir);
    expect(manager.getPool(repoDir)).toBeUndefined();
    releaseDispose();
    await Promise.all([disposing, warming]);
    disposeSpy.mockRestore();

    const replacement = manager.getPool(repoDir);
    expect(replacement).toBeDefined();
    expect(replacement).not.toBe(firstPool);
    expect(replacement!.readyCount).toBe(1);
    const dirs = (
      await fs.readdir(path.join(repoDir, '.qwen', 'worktrees'))
    ).filter(isStandbyWorktreeName);
    expect(dirs).toHaveLength(1);
  });

  it('pre-warms standbys at an explicit baseCommit and preserves it on refill, falling back to HEAD on invalid ref', async () => {
    const { repoDir, initialHead } = await createGitRepo();
    gitSync(repoDir, ['checkout', '-b', 'ahead-ref']);
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'v2\n', 'utf8');
    gitSync(repoDir, ['add', 'file.txt']);
    gitSync(repoDir, ['commit', '-m', 'ahead']);
    const aheadCommit = gitSync(repoDir, ['rev-parse', 'HEAD']);
    gitSync(repoDir, ['checkout', 'main']);
    expect(gitSync(repoDir, ['rev-parse', 'HEAD'])).toBe(initialHead);

    const manager = new WorktreeStandbyPoolManager({ size: 1 });
    poolsToDispose.push({ dispose: () => manager.disposeAll() });

    await manager.warmForWorkspace(repoDir, { baseCommit: aheadCommit });
    const pool = manager.getPool(repoDir);
    expect(pool).toBeDefined();
    expect(pool!.readyCount).toBe(1);

    const wtDir = path.join(repoDir, '.qwen', 'worktrees');
    const [standbyBefore] = (await fs.readdir(wtDir)).filter(
      isStandbyWorktreeName,
    );
    expect(standbyBefore).toBeDefined();
    expect(
      gitSync(path.join(wtDir, standbyBefore!), ['rev-parse', 'HEAD']),
    ).toBe(aheadCommit);

    const claimed = await manager.claimForWorkspace(repoDir, {
      slug: 'fresh-claimed',
      baseCommit: aheadCommit,
      detached: true,
    });
    expect(claimed).not.toBeNull();
    expect(gitSync(claimed!.worktree.path, ['rev-parse', 'HEAD'])).toBe(
      aheadCommit,
    );

    // Replenishment triggered by claim must continue warming at aheadCommit.
    await pool!.warm();
    const [standbyAfter] = (await fs.readdir(wtDir)).filter(
      isStandbyWorktreeName,
    );
    expect(standbyAfter).toBeDefined();
    expect(
      gitSync(path.join(wtDir, standbyAfter!), ['rev-parse', 'HEAD']),
    ).toBe(aheadCommit);

    // An unresolvable warm baseCommit clears cleanly and falls back to HEAD.
    const fallbackPool = new WorktreeStandbyPool(repoDir, {
      size: 1,
      worktreeRoot: '.alt-trees',
    });
    poolsToDispose.push(fallbackPool);
    await fallbackPool.warm({ baseCommit: '0'.repeat(40) });
    expect(fallbackPool.readyCount).toBe(1);
    const altDir = path.join(repoDir, '.alt-trees');
    const [fallbackStandby] = (await fs.readdir(altDir)).filter(
      isStandbyWorktreeName,
    );
    expect(
      gitSync(path.join(altDir, fallbackStandby!), ['rev-parse', 'HEAD']),
    ).toBe(initialHead);
  });

  it('POST /session upgrades a stale clean main to origin/main, warms standby at origin/main, and claims it on the next request', async () => {
    const { repoDir, initialHead } = await createGitRepo();
    const runtimeBaseDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-standby-fresh-'),
    );
    tempDirs.push(runtimeBaseDir);

    gitSync(repoDir, ['checkout', '-b', 'tmp-remote']);
    await fs.writeFile(path.join(repoDir, 'file.txt'), 'v2\n', 'utf8');
    gitSync(repoDir, ['add', 'file.txt']);
    gitSync(repoDir, ['commit', '-m', 'remote-ahead']);
    const remoteCommit = gitSync(repoDir, ['rev-parse', 'HEAD']);
    gitSync(repoDir, ['update-ref', 'refs/remotes/origin/main', remoteCommit]);
    gitSync(repoDir, [
      'symbolic-ref',
      'refs/remotes/origin/HEAD',
      'refs/remotes/origin/main',
    ]);
    gitSync(repoDir, ['checkout', 'main']);
    gitSync(repoDir, ['branch', '-D', 'tmp-remote']);
    expect(gitSync(repoDir, ['rev-parse', 'HEAD'])).toBe(initialHead);

    const manager = new WorktreeStandbyPoolManager({ size: 1 });
    poolsToDispose.push({ dispose: () => manager.disposeAll() });

    let nextId = 0;
    const fakeBridge = {
      listWorkspaceSessions: () => [],
      spawnOrAttach: vi.fn(
        async (req: {
          workspaceCwd: string;
          initialCwd?: { path: string };
          worktree?: Record<string, unknown>;
        }) => {
          const sessionId = `00000000-0000-4000-8000-${String(++nextId).padStart(12, '0')}`;
          const landed = req.initialCwd?.path
            ? await fs.realpath(req.initialCwd.path)
            : req.workspaceCwd;
          return {
            sessionId,
            clientId: 'test-client',
            attached: false,
            workspaceCwd: req.workspaceCwd,
            currentCwd: landed,
            worktree: req.worktree,
          };
        },
      ),
      changeSessionCwd: vi.fn(async (_id: string, opts: { path: string }) => ({
        newCwd: await fs.realpath(opts.path),
      })),
      setSessionWorktree: vi.fn(),
    };

    const workspaceRegistry = createWorkspaceRegistry([
      {
        workspaceId: 'primary',
        workspaceCwd: repoDir,
        sessionRuntimeBaseDir: runtimeBaseDir,
        primary: true,
        trusted: true,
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
        res.status(500).json({
          error: err instanceof Error ? err.message : String(err),
        });
      },
      worktreeStandbyPools: manager,
      sessionShellCommandEnabled: false,
      languageCodes: ['en'],
    });

    const createSpy = vi.spyOn(
      GitWorktreeService.prototype,
      'createUserWorktree',
    );

    const first = await request(app)
      .post('/session')
      .send({ worktree: { slug: 'fresh-cold' } });
    expect(first.status).toBe(200);
    expect(first.body.worktree.baseCommit).toBe(remoteCommit);
    expect(gitSync(first.body.worktree.path, ['rev-parse', 'HEAD'])).toBe(
      remoteCommit,
    );
    expect(createSpy).toHaveBeenCalledTimes(1);

    const pool = manager.getPool(repoDir);
    expect(pool).toBeDefined();
    await pool!.warm();
    const wtDir = path.join(repoDir, '.qwen', 'worktrees');
    const [standbyName] = (await fs.readdir(wtDir)).filter(
      isStandbyWorktreeName,
    );
    expect(standbyName).toBeDefined();
    expect(gitSync(path.join(wtDir, standbyName!), ['rev-parse', 'HEAD'])).toBe(
      remoteCommit,
    );

    const second = await request(app)
      .post('/session')
      .send({ worktree: { slug: 'fresh-warm' } });
    expect(second.status).toBe(200);
    expect(second.body.worktree.baseCommit).toBe(remoteCommit);
    expect(gitSync(second.body.worktree.path, ['rev-parse', 'HEAD'])).toBe(
      remoteCommit,
    );
    expect(createSpy).toHaveBeenCalledTimes(1);
  });
});
