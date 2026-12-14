/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GitWorktreeService } from './gitWorktreeService.js';

describe('GitWorktreeService — git index.lock handling and lock-free dirty carry', () => {
  let repoRoot: string;

  const runGit = (args: string[], cwd = repoRoot) =>
    execFileSync('git', args, { cwd, stdio: 'pipe' });

  beforeEach(() => {
    repoRoot = mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-index-lock-'));
    runGit(['init', '-b', 'main']);
    runGit(['config', 'user.email', 'test@example.com']);
    runGit(['config', 'user.name', 'Test User']);
    runGit(['config', 'commit.gpgsign', 'false']);
    writeFileSync(path.join(repoRoot, 'tracked.txt'), 'base\n');
    runGit(['add', '.']);
    runGit(['commit', '--no-verify', '-m', 'init']);
  });

  afterEach(() => {
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it('refuses dirty carry with typed worktree_git_locked, leaves no checkout, and recovers after lock removal', async () => {
    await fs.writeFile(path.join(repoRoot, 'tracked.txt'), 'dirty edit\n');
    const lockPath = path.join(repoRoot, '.git', 'index.lock');
    await fs.writeFile(lockPath, '');

    const service = new GitWorktreeService(repoRoot);
    const blocked = await service.createUserWorktree('locked-wt', 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(blocked.success).toBe(false);
    expect(blocked.code).toBe('worktree_git_locked');
    expect(blocked.gitLock).toMatchObject({
      stale: false,
      lockPath: '.git/index.lock',
    });
    expect(blocked.error).toContain('.git/index.lock');
    expect(blocked.error).toContain('Wait for it to finish');
    expect(blocked.error).not.toContain(repoRoot);
    await expect(
      fs.lstat(service.getUserWorktreePath('locked-wt')),
    ).rejects.toThrow();

    await fs.rm(lockPath, { force: true });
    const recovered = await service.createUserWorktree('locked-wt', 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(recovered.success).toBe(true);
    expect(
      await fs.readFile(
        path.join(recovered.worktree!.path, 'tracked.txt'),
        'utf8',
      ),
    ).toBe('dirty edit\n');
  });

  it('does not block worktree creation when carryDirtyState is false, even with an aged index.lock (R1-6)', async () => {
    const lockPath = path.join(repoRoot, '.git', 'index.lock');
    await fs.writeFile(lockPath, '');
    const oldSec = (Date.now() - 20 * 60 * 1000) / 1000;
    await fs.utimes(lockPath, oldSec, oldSec);

    const service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree('plain-wt', 'main', {
      detached: true,
      carryDirtyState: false,
    });
    expect(created.success).toBe(true);
    expect(created.worktree?.path).toBeTruthy();

    // By contrast, carryDirtyState: true refuses even on a clean tree while index.lock exists (R1-12).
    const cleanCarryBlocked = await service.createUserWorktree(
      'clean-carry-wt',
      'main',
      { detached: true, carryDirtyState: true },
    );
    expect(cleanCarryBlocked.success).toBe(false);
    expect(cleanCarryBlocked.code).toBe('worktree_git_locked');
    expect(cleanCarryBlocked.gitLock?.lockPath).toBe('.git/index.lock');
  });

  it('probes dirtyStateSource when carrying from a linked worktree (R1-6)', async () => {
    const service = new GitWorktreeService(repoRoot);
    const sourceWt = await service.createUserWorktree('source-wt', 'main', {
      detached: true,
      carryDirtyState: false,
    });
    expect(sourceWt.success).toBe(true);
    const sourceWtPath = sourceWt.worktree!.path;
    const sourceWtGitDir = execFileSync(
      'git',
      ['rev-parse', '--absolute-git-dir'],
      { cwd: sourceWtPath, encoding: 'utf8' },
    ).trim();
    const wtLockPath = path.join(sourceWtGitDir, 'index.lock');
    await fs.writeFile(wtLockPath, '');

    const fastFailRoot = path.join(repoRoot, '.qwen', 'wt-fastfail-root');
    const fastFailService = new GitWorktreeService(repoRoot, {
      worktreeRoot: '.qwen/wt-fastfail-root',
    });
    const blocked = await fastFailService.createUserWorktree(
      'child-wt',
      'main',
      {
        detached: true,
        carryDirtyState: true,
        dirtyStateSource: sourceWtPath,
      },
    );
    expect(blocked.success).toBe(false);
    expect(blocked.code).toBe('worktree_git_locked');
    expect(blocked.gitLock?.lockPath).toMatch(
      /^\.git\/worktrees\/[^/]+\/index\.lock$/,
    );
    expect(blocked.error).not.toContain(repoRoot);
    // Pre-check fails before mkdir(worktreesDir) / git worktree add runs.
    await expect(fs.lstat(fastFailRoot)).rejects.toThrow();
  });

  it('preserves worktree_merge_in_progress precedence when both unmerged index and index.lock exist (R1-11)', async () => {
    runGit(['checkout', '-b', 'side']);
    writeFileSync(path.join(repoRoot, 'tracked.txt'), 'side\n');
    runGit(['commit', '--no-verify', '-am', 'side']);
    runGit(['checkout', 'main']);
    writeFileSync(path.join(repoRoot, 'tracked.txt'), 'main\n');
    runGit(['commit', '--no-verify', '-am', 'main']);
    try {
      runGit(['merge', 'side']);
    } catch {
      // Expected merge conflict leaves an unmerged 3-stage index.
    }

    const lockPath = path.join(repoRoot, '.git', 'index.lock');
    await fs.writeFile(lockPath, '');
    const oldSec = (Date.now() - 20 * 60 * 1000) / 1000;
    await fs.utimes(lockPath, oldSec, oldSec);

    const service = new GitWorktreeService(repoRoot);
    const refused = await service.createUserWorktree('merge-and-lock', 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(refused.success).toBe(false);
    expect(refused.code).toBe('worktree_merge_in_progress');
    await expect(
      fs.lstat(service.getUserWorktreePath('merge-and-lock')),
    ).rejects.toThrow();
  });

  it('captures dirty state via temporary GIT_INDEX_FILE without touching the source .git/index (R1-6)', async () => {
    await fs.writeFile(path.join(repoRoot, 'tracked.txt'), 'concurrent edit\n');
    const sourceIndexPath = path.join(repoRoot, '.git', 'index');
    const beforeIndex = await fs.lstat(sourceIndexPath);

    const service = new GitWorktreeService(repoRoot);
    const [first, second] = await Promise.all([
      service.createUserWorktree('concurrent-wt-a', 'main', {
        detached: true,
        carryDirtyState: true,
      }),
      service.createUserWorktree('concurrent-wt-b', 'main', {
        detached: true,
        carryDirtyState: true,
      }),
    ]);
    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(
      await fs.readFile(path.join(first.worktree!.path, 'tracked.txt'), 'utf8'),
    ).toBe('concurrent edit\n');
    expect(
      await fs.readFile(
        path.join(second.worktree!.path, 'tracked.txt'),
        'utf8',
      ),
    ).toBe('concurrent edit\n');

    const afterIndex = await fs.lstat(sourceIndexPath);
    expect(afterIndex.ino).toBe(beforeIndex.ino);
    expect(afterIndex.mtimeMs).toBe(beforeIndex.mtimeMs);
    await expect(
      fs.lstat(path.join(repoRoot, '.git', 'index.lock')),
    ).rejects.toThrow();
  });
});
