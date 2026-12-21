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
import { captureStashCreateSafe } from './git-index-lock.js';
import {
  GitWorktreeService,
  carryApplyErrorDetection,
} from './gitWorktreeService.js';

describe('captureStashCreateSafe / GitWorktreeService — stat-dirty silent exit-1 recovery', () => {
  let repoRoot: string;

  const runGit = (args: string[], cwd = repoRoot): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

  /**
   * Shift a tracked file's mtime past the index timestamp without changing its
   * content so git enters the stat-dirty / content-clean state (avoiding
   * same-second racy-git checks), and assert both preconditions before testing.
   */
  const makeStatDirtyContentClean = async (
    relPath: string,
    cwd = repoRoot,
  ): Promise<void> => {
    const indexPath = path.join(cwd, '.git', 'index');
    const filePath = path.join(cwd, relPath);
    const indexStat = await fs.lstat(indexPath);
    const futureSec = Math.max(Date.now(), indexStat.mtimeMs) / 1000 + 5;
    await fs.utimes(filePath, futureSec, futureSec);

    // Use `--no-optional-locks status --porcelain` and `diff-files -p` (NOT
    // `git diff`, which refreshes and rewrites `.git/index` even under
    // `--no-optional-locks`, accidentally healing the fixture before the test).
    const diffFilesBefore = runGit(
      ['--no-optional-locks', 'diff-files', '--name-only'],
      cwd,
    );
    const statusClean = runGit(
      ['--no-optional-locks', 'status', '--porcelain'],
      cwd,
    );
    const diffPatch = runGit(['--no-optional-locks', 'diff-files', '-p'], cwd);
    const diffFilesAfter = runGit(
      ['--no-optional-locks', 'diff-files', '--name-only'],
      cwd,
    );
    expect(diffFilesBefore.split('\n').filter(Boolean)).toContain(relPath);
    expect(statusClean).toBe('');
    expect(diffPatch).toBe('');
    expect(diffFilesAfter.split('\n').filter(Boolean)).toContain(relPath);
  };

  /**
   * Create a git shim that exits 1 with empty stdout/stderr on every
   * `stash create` invocation, counts invocations, and delegates everything
   * else to real git.
   */
  const withSilentStashCreateShim = async <T>(
    fn: (countFile: string) => Promise<T>,
  ): Promise<T> => {
    const realGit = execFileSync('bash', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim();
    const shimDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-stat-dirty-shim-'),
    );
    const countFile = path.join(shimDir, 'count');
    const shim = path.join(shimDir, 'git');
    await fs.writeFile(
      shim,
      `#!/bin/bash\nprev=""\nfor a in "$@"; do\n  if [ "$prev" = "stash" ] && [ "$a" = "create" ]; then\n    echo 1 >> "${countFile}"\n    exit 1\n  fi\n  prev="$a"\ndone\nexec "${realGit}" "$@"\n`,
    );
    await fs.chmod(shim, 0o755);
    const originalPath = process.env['PATH'];
    process.env['PATH'] = `${shimDir}:${originalPath}`;
    try {
      return await fn(countFile);
    } finally {
      process.env['PATH'] = originalPath;
      await fs.rm(shimDir, { recursive: true, force: true });
    }
  };

  beforeEach(() => {
    repoRoot = mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-stat-dirty-'));
    runGit(['init', '-b', 'main']);
    runGit(['config', 'user.email', 'test@example.com']);
    runGit(['config', 'user.name', 'Test User']);
    runGit(['config', 'commit.gpgsign', 'false']);
    writeFileSync(path.join(repoRoot, 'tracked.txt'), 'base\n');
    writeFileSync(path.join(repoRoot, 'other.txt'), 'other-base\n');
    runGit(['add', '.']);
    runGit(['commit', '--no-verify', '-m', 'init']);
  });

  afterEach(() => {
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it('recovers twice in a row on a stat-dirty / content-clean repo without touching source .git/index', async () => {
    await makeStatDirtyContentClean('tracked.txt');
    const sourceIndexPath = path.join(repoRoot, '.git', 'index');
    const beforeIndex = await fs.lstat(sourceIndexPath);

    const service = new GitWorktreeService(repoRoot);
    const first = await service.createUserWorktree('stat-clean-1', 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(first.success).toBe(true);
    expect(
      await fs.readFile(path.join(first.worktree!.path, 'tracked.txt'), 'utf8'),
    ).toBe('base\n');

    const second = await service.createUserWorktree('stat-clean-2', 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(second.success).toBe(true);
    expect(
      await fs.readFile(
        path.join(second.worktree!.path, 'tracked.txt'),
        'utf8',
      ),
    ).toBe('base\n');

    // Source .git/index must remain untouched (no source index write/lock).
    const afterIndex = await fs.lstat(sourceIndexPath);
    expect(afterIndex.ino).toBe(beforeIndex.ino);
    expect(afterIndex.mtimeMs).toBe(beforeIndex.mtimeMs);
    expect(
      runGit(['--no-optional-locks', 'diff-files', '--name-only']),
    ).toContain('tracked.txt');
  });

  it('carries untracked files when the repo is stat-dirty / content-clean', async () => {
    await makeStatDirtyContentClean('tracked.txt');
    await fs.writeFile(path.join(repoRoot, 'untracked.txt'), 'fresh note\n');

    const service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree(
      'stat-with-untracked',
      'main',
      {
        detached: true,
        carryDirtyState: true,
      },
    );
    expect(created.success).toBe(true);
    expect(
      await fs.readFile(
        path.join(created.worktree!.path, 'untracked.txt'),
        'utf8',
      ),
    ).toBe('fresh note\n');
    expect(
      await fs.readFile(
        path.join(created.worktree!.path, 'tracked.txt'),
        'utf8',
      ),
    ).toBe('base\n');
  });

  it('carries real tracked edits alongside an unrelated stat-dirty file', async () => {
    await makeStatDirtyContentClean('tracked.txt');
    await fs.writeFile(path.join(repoRoot, 'other.txt'), 'real edit\n');

    const service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree('stat-plus-edit', 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(created.success).toBe(true);
    expect(
      await fs.readFile(path.join(created.worktree!.path, 'other.txt'), 'utf8'),
    ).toBe('real edit\n');
    expect(
      await fs.readFile(
        path.join(created.worktree!.path, 'tracked.txt'),
        'utf8',
      ),
    ).toBe('base\n');
  });

  it('createStashSnapshot returns empty string on stat-dirty / content-clean repo and commit SHA on real edits', async () => {
    await makeStatDirtyContentClean('tracked.txt');
    const sourceIndexPath = path.join(repoRoot, '.git', 'index');
    const beforeIndex = await fs.lstat(sourceIndexPath);

    const service = new GitWorktreeService(repoRoot);
    expect(await service.createStashSnapshot(repoRoot)).toBe('');

    const afterIndex = await fs.lstat(sourceIndexPath);
    expect(afterIndex.ino).toBe(beforeIndex.ino);
    expect(afterIndex.mtimeMs).toBe(beforeIndex.mtimeMs);

    const directCapture = await captureStashCreateSafe(
      repoRoot,
      carryApplyErrorDetection,
    );
    expect(directCapture).toEqual({
      stashCommit: '',
      captureError: null,
      gitLock: null,
      statRefreshRecovered: true,
    });

    await fs.writeFile(path.join(repoRoot, 'tracked.txt'), 'handoff edit\n');
    const snapshot = await service.createStashSnapshot(repoRoot);
    expect(snapshot).toMatch(/^[0-9a-f]{40}$/);
    expect(runGit(['cat-file', '-t', snapshot])).toBe('commit');
  });

  it('self-heals on the fallback direct-index path when temporary index copy is skipped', async () => {
    await makeStatDirtyContentClean('tracked.txt');

    const result = await captureStashCreateSafe(
      repoRoot,
      carryApplyErrorDetection,
      {
        knownIndexPath: path.join(repoRoot, '.git', 'missing-forces-fallback'),
      },
    );
    expect(result).toEqual({
      stashCommit: '',
      captureError: null,
      gitLock: null,
      statRefreshRecovered: true,
    });
    // Fallback ran directly against .git/index, so git refreshed the source index.
    expect(runGit(['--no-optional-locks', 'diff-files', '--name-only'])).toBe(
      '',
    );
  });

  it.skipIf(process.platform === 'win32')(
    'still refuses createUserWorktree on persistent silent exit 1 without duplicate Error: prefix',
    async () => {
      await fs.writeFile(path.join(repoRoot, 'tracked.txt'), 'dirty\n');
      const service = new GitWorktreeService(repoRoot);

      const { created, attempts } = await withSilentStashCreateShim(
        async (countFile) => {
          const res = await service.createUserWorktree(
            'persistent-silent',
            'main',
            {
              detached: true,
              carryDirtyState: true,
            },
          );
          const countRaw = await fs.readFile(countFile, 'utf8');
          return {
            created: res,
            attempts: countRaw.trim().split('\n').filter(Boolean).length,
          };
        },
      );

      expect(attempts).toBe(2);
      expect(created.success).toBe(false);
      expect(created.code).toBeUndefined();
      expect(created.error).toContain('dirty state');
      expect(created.error).toContain('git exited with code 1');
      expect(created.error).not.toContain('Error: git exited');
      await expect(
        fs.lstat(service.getUserWorktreePath('persistent-silent')),
      ).rejects.toThrow();
      expect(
        await fs.readFile(path.join(repoRoot, 'tracked.txt'), 'utf8'),
      ).toBe('dirty\n');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'still rejects createStashSnapshot on persistent silent exit 1 without duplicate Error: prefix',
    async () => {
      await fs.writeFile(path.join(repoRoot, 'tracked.txt'), 'dirty\n');
      const service = new GitWorktreeService(repoRoot);

      const { caught, attempts } = await withSilentStashCreateShim(
        async (countFile) => {
          let err: unknown;
          try {
            await service.createStashSnapshot(repoRoot);
          } catch (e) {
            err = e;
          }
          const countRaw = await fs.readFile(countFile, 'utf8');
          return {
            caught: err,
            attempts: countRaw.trim().split('\n').filter(Boolean).length,
          };
        },
      );

      expect(attempts).toBe(2);
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toContain('git exited with code 1');
      expect((caught as Error).message).not.toContain('Error: git exited');
    },
  );

  it('preserves worktree_git_locked when index.lock exists and worktree_merge_in_progress on unmerged index', async () => {
    await makeStatDirtyContentClean('tracked.txt');
    const lockPath = path.join(repoRoot, '.git', 'index.lock');
    await fs.writeFile(lockPath, '');

    const service = new GitWorktreeService(repoRoot);
    const locked = await service.createUserWorktree('locked-stat', 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(locked.success).toBe(false);
    expect(locked.code).toBe('worktree_git_locked');
    expect(locked.gitLock?.lockPath).toBe('.git/index.lock');
    await expect(
      fs.lstat(service.getUserWorktreePath('locked-stat')),
    ).rejects.toThrow();

    await fs.rm(lockPath, { force: true });

    runGit(['checkout', '-b', 'side']);
    await fs.writeFile(path.join(repoRoot, 'tracked.txt'), 'side\n');
    runGit(['commit', '--no-verify', '-am', 'side']);
    runGit(['checkout', 'main']);
    await fs.writeFile(path.join(repoRoot, 'tracked.txt'), 'main-conflict\n');
    runGit(['commit', '--no-verify', '-am', 'main-conflict']);
    let mergeFailed = false;
    try {
      runGit(['merge', 'side']);
    } catch {
      mergeFailed = true;
    }
    expect(mergeFailed).toBe(true);

    const unmerged = await service.createUserWorktree('unmerged-stat', 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(unmerged.success).toBe(false);
    expect(unmerged.code).toBe('worktree_merge_in_progress');
    await expect(
      fs.lstat(service.getUserWorktreePath('unmerged-stat')),
    ).rejects.toThrow();
  });
});
