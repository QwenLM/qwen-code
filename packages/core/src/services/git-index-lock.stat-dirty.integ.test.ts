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
import {
  captureStashCreateSafe,
  withRefreshedShadowIndex,
} from './git-index-lock.js';
import {
  GitShadowIndexCache,
  defaultGitShadowIndexCache,
} from './git-shadow-index-cache.js';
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
    const pastSeconds = Math.floor(indexStat.mtimeMs / 1000) - 120;
    await fs.utimes(filePath, pastSeconds, pastSeconds);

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

  const waitForFreshSecondStart = async (): Promise<void> => {
    await new Promise((resolve) =>
      setTimeout(resolve, 1000 - (Date.now() % 1000) + 25),
    );
  };

  const readIndexEntryStatSeconds = (
    relPath: string,
    cwd = repoRoot,
  ): { ctimeSec: number; mtimeSec: number } => {
    const debug = execFileSync('git', ['ls-files', '--debug', '--', relPath], {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    const ctime = /^\s*ctime:\s*(\d+):\d+/m.exec(debug);
    const mtime = /^\s*mtime:\s*(\d+):\d+/m.exec(debug);
    if (!ctime || !mtime) {
      throw new Error(`Unable to parse ls-files --debug for ${relPath}`);
    }
    return { ctimeSec: Number(ctime[1]), mtimeSec: Number(mtime[1]) };
  };

  const configureCleanFilterFixture = async (): Promise<{
    filterDir: string;
    counterFile: string;
    countReads: () => Promise<number>;
    resetReads: () => Promise<void>;
  }> => {
    const filterDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-clean-filter-'),
    );
    const counterFile = path.join(filterDir, 'count');
    await fs.writeFile(counterFile, '');
    const scriptPath = path.join(filterDir, 'clean.sh');
    await fs.writeFile(
      scriptPath,
      `#!/bin/sh\necho 1 >> "${counterFile}"\ncat\n`,
    );
    await fs.chmod(scriptPath, 0o755);
    runGit(['config', 'filter.cnt.clean', scriptPath]);
    runGit(['config', 'filter.cnt.smudge', 'cat']);
    await fs.writeFile(
      path.join(repoRoot, '.gitattributes'),
      'filter-*.txt filter=cnt\n',
    );
    for (let i = 0; i < 8; i++) {
      await fs.writeFile(
        path.join(repoRoot, `filter-${i}.txt`),
        `payload-${i}\n`.repeat(20),
      );
    }
    await fs.writeFile(path.join(repoRoot, 'deleted.txt'), 'delete-me\n');
    runGit(['add', '.']);
    runGit(['commit', '--no-verify', '-m', 'add clean filter fixtures']);
    return {
      filterDir,
      counterFile,
      countReads: async () => {
        const raw = await fs.readFile(counterFile, 'utf8').catch(() => '');
        return raw.split('\n').filter(Boolean).length;
      },
      resetReads: async () => {
        await fs.writeFile(counterFile, '');
      },
    };
  };

  beforeEach(() => {
    repoRoot = mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-stat-dirty-'));
    runGit(['init', '-b', 'main']);
    runGit(['config', 'user.email', 'test@example.com']);
    runGit(['config', 'user.name', 'Test User']);
    runGit(['config', 'commit.gpgsign', 'false']);
    runGit(['config', 'core.hooksPath', path.join(repoRoot, '.git', 'hooks')]);
    runGit(['config', 'index.version', '2']);
    writeFileSync(path.join(repoRoot, 'tracked.txt'), 'base\n');
    writeFileSync(path.join(repoRoot, 'other.txt'), 'other-base\n');
    runGit(['add', '.']);
    runGit(['commit', '--no-verify', '-m', 'init']);
  });

  afterEach(async () => {
    await defaultGitShadowIndexCache.clear();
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
    await waitForFreshSecondStart();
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
    // createStashSnapshot already populated defaultGitShadowIndexCache, so this
    // follow-up hits the shadow cache directly on attempt 1 without retrying.
    expect(directCapture).toEqual({
      stashCommit: '',
      captureError: null,
      gitLock: null,
      statRefreshRecovered: false,
      fromShadowCache: true,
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
      fromShadowCache: false,
    });
    // Fallback ran directly against .git/index, so git refreshed the source index.
    expect(runGit(['--no-optional-locks', 'diff-files', '--name-only'])).toBe(
      '',
    );
  });

  it('reuses shadow cache across stat-dirty captures, still detects unstaged edits, invalidates on git add, and recovers from corrupted cache', async () => {
    await makeStatDirtyContentClean('tracked.txt');
    const cacheBase = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-shadow-e2e-'),
    );
    const shadowCache = new GitShadowIndexCache({ baseDir: cacheBase });
    await waitForFreshSecondStart();
    try {
      // 1st capture: stat-dirty self-heals and populates the shadow cache.
      const first = await captureStashCreateSafe(
        repoRoot,
        carryApplyErrorDetection,
        { shadowCache },
      );
      expect(first).toEqual({
        stashCommit: '',
        captureError: null,
        gitLock: null,
        statRefreshRecovered: true,
        fromShadowCache: false,
      });
      expect(shadowCache.size).toBe(1);

      // 2nd capture: hits shadow cache directly on attempt 1 (no retry).
      const second = await captureStashCreateSafe(
        repoRoot,
        carryApplyErrorDetection,
        { shadowCache },
      );
      expect(second).toEqual({
        stashCommit: '',
        captureError: null,
        gitLock: null,
        statRefreshRecovered: false,
        fromShadowCache: true,
      });

      // 3rd capture: unstaged working-tree edit (source .git/index unchanged)
      // still hits shadow cache AND faithfully captures the real tracked edit.
      await fs.writeFile(path.join(repoRoot, 'other.txt'), 'unstaged-edit\n');
      const third = await captureStashCreateSafe(
        repoRoot,
        carryApplyErrorDetection,
        { shadowCache },
      );
      expect(third.captureError).toBeNull();
      expect(third.fromShadowCache).toBe(true);
      expect(third.statRefreshRecovered).toBe(false);
      expect(third.stashCommit).toMatch(/^[0-9a-f]{40}$/);
      expect(runGit(['show', `${third.stashCommit}:other.txt`])).toBe(
        'unstaged-edit',
      );

      // Corrupt the backing shadow index file on disk -> captureStashCreateSafe
      // must evict it and fall back cleanly to copying the source index.
      const entries = await fs.readdir(cacheBase);
      const cacheSubdir = entries.find((e) =>
        e.startsWith('qwen-shadow-index-cache-'),
      );
      expect(cacheSubdir).toBeTruthy();
      const cacheFiles = await fs.readdir(path.join(cacheBase, cacheSubdir!));
      const indexFile = cacheFiles.find((f) => f.endsWith('.index'));
      expect(indexFile).toBeTruthy();
      await fs.writeFile(
        path.join(cacheBase, cacheSubdir!, indexFile!),
        'corrupted-not-a-git-index',
      );

      const afterCorrupt = await captureStashCreateSafe(
        repoRoot,
        carryApplyErrorDetection,
        { shadowCache },
      );
      expect(afterCorrupt.captureError).toBeNull();
      expect(afterCorrupt.fromShadowCache).toBe(false);
      expect(afterCorrupt.stashCommit).toMatch(/^[0-9a-f]{40}$/);
      expect(shadowCache.size).toBe(0);

      // Re-populate shadow cache on clean stat-dirty tree, then mutate the
      // source .git/index via `git add` -> fingerprint changes, cache evicts.
      runGit(['checkout', '--', 'other.txt']);
      await makeStatDirtyContentClean('tracked.txt');
      await waitForFreshSecondStart();
      const repopulated = await captureStashCreateSafe(
        repoRoot,
        carryApplyErrorDetection,
        { shadowCache },
      );
      expect(repopulated.statRefreshRecovered).toBe(true);
      expect(shadowCache.size).toBe(1);

      await fs.writeFile(path.join(repoRoot, 'other.txt'), 'staged-edit\n');
      runGit(['add', 'other.txt']);
      const afterStage = await captureStashCreateSafe(
        repoRoot,
        carryApplyErrorDetection,
        { shadowCache },
      );
      expect(afterStage.captureError).toBeNull();
      expect(afterStage.fromShadowCache).toBe(false);
      expect(afterStage.stashCommit).toMatch(/^[0-9a-f]{40}$/);
      expect(runGit(['show', `${afterStage.stashCommit}:other.txt`])).toBe(
        'staged-edit',
      );
      expect(shadowCache.size).toBe(0);
    } finally {
      await shadowCache.clear();
      await fs.rm(cacheBase, { recursive: true, force: true });
    }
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

  it('preserves the index mtime baseline so a same-second equal-size edit is still captured', async () => {
    const initialHead = runGit(['rev-parse', 'HEAD']);
    let aligned = false;
    for (let attempt = 0; attempt < 8 && !aligned; attempt++) {
      runGit(['reset', '--hard', initialHead]);
      await waitForFreshSecondStart();
      await fs.writeFile(path.join(repoRoot, 'tracked.txt'), 'next\n');
      runGit(['add', 'tracked.txt']);
      // Plumbing commit keeps HEAD tree equal to the staged 'next' content
      // without `git commit` refreshing the index entry's cached stat.
      const tree = runGit(['write-tree']);
      const commit = runGit([
        'commit-tree',
        tree,
        '-p',
        initialHead,
        '-m',
        `racily-clean-${attempt}`,
      ]);
      runGit(['update-ref', 'refs/heads/main', commit]);
      await fs.writeFile(path.join(repoRoot, 'tracked.txt'), 'edit\n');
      const entry = readIndexEntryStatSeconds('tracked.txt');
      const fileStat = await fs.lstat(path.join(repoRoot, 'tracked.txt'));
      if (
        entry.ctimeSec === Math.floor(fileStat.ctimeMs / 1000) &&
        entry.mtimeSec === Math.floor(fileStat.mtimeMs / 1000)
      ) {
        aligned = true;
      }
    }
    expect(aligned).toBe(true);
    expect(runGit(['--no-optional-locks', 'status', '--porcelain'])).toContain(
      'M tracked.txt',
    );
    // Cross a second boundary so a copy with a fresh mtime would be non-racy.
    await waitForFreshSecondStart();

    const sourceIndexPath = path.join(repoRoot, '.git', 'index');
    const beforeIndex = await fs.lstat(sourceIndexPath);
    const service = new GitWorktreeService(repoRoot);
    const snapshot = await service.createStashSnapshot(repoRoot);
    expect(snapshot).toMatch(/^[0-9a-f]{40}$/);
    expect(runGit(['show', `${snapshot}:tracked.txt`])).toBe('edit');
    const afterIndex = await fs.lstat(sourceIndexPath);
    expect(afterIndex.ino).toBe(beforeIndex.ino);
    expect(afterIndex.mtimeMs).toBe(beforeIndex.mtimeMs);
  });

  it('rejects a parseable tampered cached index via digest verification and carries newer content', async () => {
    await makeStatDirtyContentClean('tracked.txt');
    await waitForFreshSecondStart();
    const cacheBase = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-shadow-tamper-'),
    );
    const shadowCache = new GitShadowIndexCache({ baseDir: cacheBase });
    const service = new GitWorktreeService(repoRoot);
    try {
      const warmed = await captureStashCreateSafe(
        repoRoot,
        carryApplyErrorDetection,
        { shadowCache },
      );
      expect(warmed.statRefreshRecovered).toBe(true);
      expect(shadowCache.size).toBe(1);

      const cacheSubdir = (await fs.readdir(cacheBase)).find((entry) =>
        entry.startsWith('qwen-shadow-index-cache-'),
      );
      expect(cacheSubdir).toBeTruthy();
      const cacheSubdirPath = path.join(cacheBase, cacheSubdir!);
      const cachedIndexName = (await fs.readdir(cacheSubdirPath)).find((file) =>
        file.endsWith('.index'),
      );
      expect(cachedIndexName).toBeTruthy();
      const cachedIndexPath = path.join(cacheSubdirPath, cachedIndexName!);
      const indexBytes = await fs.readFile(cachedIndexPath);
      expect(indexBytes.subarray(0, 4).toString('utf8')).toBe('DIRC');
      expect(indexBytes.readUInt32BE(4)).toBe(2);
      // Flip CE_VALID on the first v2 entry (other.txt) so git would trust it
      // as unchanged if the tampered cached index were leased as-is.
      indexBytes[72] = indexBytes[72]! ^ 0x80;
      await fs.writeFile(cachedIndexPath, indexBytes);

      await fs.writeFile(
        path.join(repoRoot, 'other.txt'),
        'edited-after-corrupt-cache-longer\n',
      );
      const afterTamper = await captureStashCreateSafe(
        repoRoot,
        carryApplyErrorDetection,
        { shadowCache },
      );
      expect(afterTamper.captureError).toBeNull();
      expect(afterTamper.fromShadowCache).toBe(false);
      expect(afterTamper.stashCommit).toMatch(/^[0-9a-f]{40}$/);
      expect(runGit(['show', `${afterTamper.stashCommit}:other.txt`])).toBe(
        'edited-after-corrupt-cache-longer',
      );
      expect(shadowCache.size).toBe(0);

      const created = await service.createUserWorktree(
        'content-after-tamper',
        'main',
        { detached: true, carryDirtyState: true },
      );
      expect(created.success).toBe(true);
      expect(
        await fs.readFile(
          path.join(created.worktree!.path, 'other.txt'),
          'utf8',
        ),
      ).toBe('edited-after-corrupt-cache-longer\n');
    } finally {
      await shadowCache.clear();
      await fs.rm(cacheBase, { recursive: true, force: true });
    }
  });

  it('leases a refreshed shadow index for follow-up status commands after self-heal', async () => {
    await makeStatDirtyContentClean('tracked.txt');
    await waitForFreshSecondStart();
    const cacheBase = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-shadow-status-'),
    );
    const shadowCache = new GitShadowIndexCache({ baseDir: cacheBase });
    const sourceIndexPath = path.join(repoRoot, '.git', 'index');
    try {
      const warmed = await captureStashCreateSafe(
        repoRoot,
        carryApplyErrorDetection,
        { shadowCache },
      );
      expect(warmed.statRefreshRecovered).toBe(true);
      expect(
        runGit(['--no-optional-locks', 'diff-files', '--name-only']),
      ).toContain('tracked.txt');

      let leasedIndexPath: string | undefined;
      await withRefreshedShadowIndex(
        repoRoot,
        { knownIndexPath: sourceIndexPath, shadowCache },
        async (indexFilePath) => {
          leasedIndexPath = indexFilePath;
          expect(indexFilePath).toBeTruthy();
          const refreshedDiff = execFileSync(
            'git',
            ['--no-optional-locks', 'diff-files', '--name-only'],
            {
              cwd: repoRoot,
              env: { ...process.env, GIT_INDEX_FILE: indexFilePath! },
              encoding: 'utf8',
              stdio: 'pipe',
            },
          ).trim();
          expect(refreshedDiff).toBe('');
        },
      );
      expect(leasedIndexPath).toBeTruthy();
      await expect(fs.lstat(path.dirname(leasedIndexPath!))).rejects.toThrow();
    } finally {
      await shadowCache.clear();
      await fs.rm(cacheBase, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'bounds warm-cache transient silent exit 1 to two stash create calls',
    async () => {
      await makeStatDirtyContentClean('tracked.txt');
      const cacheBase = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-shadow-warm-count-'),
      );
      const shadowCache = new GitShadowIndexCache({ baseDir: cacheBase });
      await waitForFreshSecondStart();
      try {
        const warmed = await captureStashCreateSafe(
          repoRoot,
          carryApplyErrorDetection,
          { shadowCache },
        );
        expect(warmed.statRefreshRecovered).toBe(true);
        expect(shadowCache.size).toBe(1);

        const { result, attempts } = await withSilentStashCreateShim(
          async (countFile) => {
            const res = await captureStashCreateSafe(
              repoRoot,
              carryApplyErrorDetection,
              { shadowCache },
            );
            const countRaw = await fs.readFile(countFile, 'utf8');
            return {
              result: res,
              attempts: countRaw.trim().split('\n').filter(Boolean).length,
            };
          },
        );

        expect(attempts).toBe(2);
        expect(result.captureError).toBe('git exited with code 1');
        expect(result.fromShadowCache).toBe(true);
        expect(result.statRefreshRecovered).toBe(false);
      } finally {
        await shadowCache.clear();
        await fs.rm(cacheBase, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects caching when a same-second cp -p old-mtime overwrite follows the refresh',
    async () => {
      const oldSeconds = Math.floor(Date.now() / 1000) - 3600;
      const outsideDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-p1-outside-'),
      );
      const cacheBase = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-p1-cache-'),
      );
      const shadowCache = new GitShadowIndexCache({ baseDir: cacheBase });
      const trackedPath = path.join(repoRoot, 'tracked.txt');
      const service = new GitWorktreeService(repoRoot);
      try {
        const keepFile = path.join(outsideDir, 'base.txt');
        const editFile = path.join(outsideDir, 'edit.txt');
        await fs.writeFile(keepFile, 'base\n');
        await fs.writeFile(editFile, 'edit\n');
        await fs.utimes(keepFile, oldSeconds, oldSeconds);
        await fs.utimes(editFile, oldSeconds, oldSeconds);

        let preparedInSameSecond = false;
        for (let attempt = 0; attempt < 8 && !preparedInSameSecond; attempt++) {
          await shadowCache.clear();
          runGit(['reset', '--hard', 'HEAD']);
          await waitForFreshSecondStart();
          const secondStart = Math.floor(Date.now() / 1000);
          execFileSync('cp', ['-p', keepFile, trackedPath], { stdio: 'pipe' });
          const inodeBefore = (await fs.lstat(trackedPath)).ino;
          const warm = await captureStashCreateSafe(
            repoRoot,
            carryApplyErrorDetection,
            { shadowCache },
          );
          execFileSync('cp', ['-p', editFile, trackedPath], { stdio: 'pipe' });
          const inodeAfter = (await fs.lstat(trackedPath)).ino;
          if (Math.floor(Date.now() / 1000) !== secondStart) {
            continue;
          }
          expect(warm.statRefreshRecovered).toBe(true);
          expect(warm.stashCommit).toBe('');
          // Entry ctime sits in the refresh second, so the snapshot must not
          // be cached until a later refresh records a stable baseline.
          expect(shadowCache.size).toBe(0);
          expect(inodeAfter).toBe(inodeBefore);
          preparedInSameSecond = true;
        }
        expect(preparedInSameSecond).toBe(true);

        await waitForFreshSecondStart();
        const after = await captureStashCreateSafe(
          repoRoot,
          carryApplyErrorDetection,
          { shadowCache },
        );
        expect(after.captureError).toBeNull();
        expect(after.fromShadowCache).toBe(false);
        expect(after.statRefreshRecovered).toBe(false);
        expect(after.stashCommit).toMatch(/^[0-9a-f]{40}$/);
        expect(runGit(['show', `${after.stashCommit}:tracked.txt`])).toBe(
          'edit',
        );

        const created = await service.createUserWorktree(
          'p1-carry-edit',
          'main',
          { detached: true, carryDirtyState: true },
        );
        expect(created.success).toBe(true);
        expect(
          await fs.readFile(
            path.join(created.worktree!.path, 'tracked.txt'),
            'utf8',
          ),
        ).toBe('edit\n');
      } finally {
        await shadowCache.clear();
        await fs.rm(cacheBase, { recursive: true, force: true });
        await fs.rm(outsideDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'bypasses shadow caching when core.trustctime is disabled',
    async () => {
      runGit(['config', 'core.trustctime', 'false']);
      const oldSeconds = Math.floor(Date.now() / 1000) - 3600;
      const outsideDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-no-ctime-outside-'),
      );
      const cacheBase = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-no-ctime-cache-'),
      );
      const shadowCache = new GitShadowIndexCache({ baseDir: cacheBase });
      const trackedPath = path.join(repoRoot, 'tracked.txt');
      try {
        const keepFile = path.join(outsideDir, 'base.txt');
        const editFile = path.join(outsideDir, 'edit.txt');
        await fs.writeFile(keepFile, 'base\n');
        await fs.writeFile(editFile, 'edit\n');
        await fs.utimes(keepFile, oldSeconds, oldSeconds);
        await fs.utimes(editFile, oldSeconds, oldSeconds);

        execFileSync('cp', ['-p', keepFile, trackedPath], { stdio: 'pipe' });
        const inodeBefore = (await fs.lstat(trackedPath)).ino;
        // Wait past the cp second so the stability rule alone would accept this
        // snapshot; only the trustctime=false policy gate keeps it uncached.
        await waitForFreshSecondStart();
        const warm = await captureStashCreateSafe(
          repoRoot,
          carryApplyErrorDetection,
          { shadowCache },
        );
        expect(warm.statRefreshRecovered).toBe(true);
        expect(shadowCache.size).toBe(0);

        await new Promise((resolve) => setTimeout(resolve, 2100));
        execFileSync('cp', ['-p', editFile, trackedPath], { stdio: 'pipe' });
        const inodeAfter = (await fs.lstat(trackedPath)).ino;
        expect(inodeAfter).toBe(inodeBefore);

        const after = await captureStashCreateSafe(
          repoRoot,
          carryApplyErrorDetection,
          { shadowCache },
        );
        expect(after.captureError).toBeNull();
        expect(after.fromShadowCache).toBe(false);
        expect(after.stashCommit).toMatch(/^[0-9a-f]{40}$/);
        expect(runGit(['show', `${after.stashCommit}:tracked.txt`])).toBe(
          'edit',
        );
      } finally {
        await shadowCache.clear();
        await fs.rm(cacheBase, { recursive: true, force: true });
        await fs.rm(outsideDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'bypasses shadow caching when core.checkStat is minimal',
    async () => {
      runGit(['config', 'core.checkStat', 'minimal']);
      const oldSeconds = Math.floor(Date.now() / 1000) - 3600;
      const outsideDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-minimal-stat-outside-'),
      );
      const cacheBase = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-minimal-stat-cache-'),
      );
      const shadowCache = new GitShadowIndexCache({ baseDir: cacheBase });
      const trackedPath = path.join(repoRoot, 'tracked.txt');
      try {
        const keepFile = path.join(outsideDir, 'base.txt');
        const editFile = path.join(outsideDir, 'edit.txt');
        await fs.writeFile(keepFile, 'base\n');
        await fs.writeFile(editFile, 'edit\n');
        await fs.utimes(keepFile, oldSeconds, oldSeconds);
        await fs.utimes(editFile, oldSeconds, oldSeconds);

        execFileSync('cp', ['-p', keepFile, trackedPath], { stdio: 'pipe' });
        await waitForFreshSecondStart();
        const warm = await captureStashCreateSafe(
          repoRoot,
          carryApplyErrorDetection,
          { shadowCache },
        );
        expect(warm.statRefreshRecovered).toBe(true);
        expect(shadowCache.size).toBe(0);

        execFileSync('cp', ['-p', editFile, trackedPath], { stdio: 'pipe' });
        const after = await captureStashCreateSafe(
          repoRoot,
          carryApplyErrorDetection,
          { shadowCache },
        );
        expect(after.captureError).toBeNull();
        expect(after.fromShadowCache).toBe(false);
        expect(after.stashCommit).toMatch(/^[0-9a-f]{40}$/);
        expect(runGit(['show', `${after.stashCommit}:tracked.txt`])).toBe(
          'edit',
        );
      } finally {
        await shadowCache.clear();
        await fs.rm(cacheBase, { recursive: true, force: true });
        await fs.rm(outsideDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'does not cache same-second-racy entries and re-validates once after the window passes',
    async () => {
      const filter = await configureCleanFilterFixture();
      const cacheBase = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-filter-cache-'),
      );
      const shadowCache = new GitShadowIndexCache({ baseDir: cacheBase });
      try {
        const filterFiles = Array.from(
          { length: 8 },
          (_, i) => `filter-${i}.txt`,
        );
        let preparedInSameSecond = false;
        for (let attempt = 0; attempt < 8 && !preparedInSameSecond; attempt++) {
          await shadowCache.clear();
          await waitForFreshSecondStart();
          const secondStart = Math.floor(Date.now() / 1000);
          const nowSeconds = Date.now() / 1000;
          for (const rel of filterFiles) {
            await fs.utimes(path.join(repoRoot, rel), nowSeconds, nowSeconds);
          }
          await filter.resetReads();
          const first = await captureStashCreateSafe(
            repoRoot,
            carryApplyErrorDetection,
            { shadowCache },
          );
          if (Math.floor(Date.now() / 1000) !== secondStart) {
            continue;
          }
          expect(first.captureError).toBeNull();
          expect(first.statRefreshRecovered).toBe(true);
          expect(shadowCache.size).toBe(0);
          preparedInSameSecond = true;
        }
        expect(preparedInSameSecond).toBe(true);

        await waitForFreshSecondStart();
        await filter.resetReads();
        const revalidated = await captureStashCreateSafe(
          repoRoot,
          carryApplyErrorDetection,
          { shadowCache },
        );
        expect(revalidated.captureError).toBeNull();
        expect(revalidated.statRefreshRecovered).toBe(true);
        expect(shadowCache.size).toBe(1);
        expect(await filter.countReads()).toBeGreaterThan(0);

        await filter.resetReads();
        const cached = await captureStashCreateSafe(
          repoRoot,
          carryApplyErrorDetection,
          { shadowCache },
        );
        expect(cached.captureError).toBeNull();
        expect(cached.statRefreshRecovered).toBe(false);
        expect(cached.fromShadowCache).toBe(true);
        expect(await filter.countReads()).toBe(0);

        await filter.resetReads();
        const indexPath = path.join(repoRoot, '.git', 'index');
        await withRefreshedShadowIndex(
          repoRoot,
          { knownIndexPath: indexPath, shadowCache },
          async (indexFilePath) => {
            expect(indexFilePath).toBeTruthy();
            execFileSync(
              'git',
              ['--no-optional-locks', 'status', '--porcelain', '-z'],
              {
                cwd: repoRoot,
                env: { ...process.env, GIT_INDEX_FILE: indexFilePath! },
                stdio: 'pipe',
              },
            );
          },
        );
        expect(await filter.countReads()).toBe(0);
      } finally {
        await shadowCache.clear();
        await fs.rm(cacheBase, { recursive: true, force: true });
        await fs.rm(filter.filterDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'leases the cached refreshed index for handoff deletion probes',
    async () => {
      const filter = await configureCleanFilterFixture();
      const worktreeParent = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-handoff-wt-'),
      );
      const worktreeDir = path.join(worktreeParent, 'wt');
      try {
        runGit(['worktree', 'add', '--detach', worktreeDir, 'HEAD']);
        const pastSeconds = Math.floor(Date.now() / 1000) - 120;
        for (let i = 0; i < 8; i++) {
          await fs.utimes(
            path.join(worktreeDir, `filter-${i}.txt`),
            pastSeconds,
            pastSeconds,
          );
        }
        await waitForFreshSecondStart();
        const wtService = new GitWorktreeService(worktreeDir);
        expect(await wtService.createStashSnapshot(worktreeDir)).toBe('');
        expect(defaultGitShadowIndexCache.size).toBe(1);

        await filter.resetReads();
        expect(await wtService.createStashSnapshot(worktreeDir)).toBe('');
        expect(await filter.countReads()).toBe(0);

        await fs.rm(path.join(worktreeDir, 'deleted.txt'));
        await fs.mkdir(path.join(worktreeDir, 'deleted.txt'));
        await fs.writeFile(
          path.join(worktreeDir, 'deleted.txt', 'inner.txt'),
          'inner\n',
        );

        await filter.resetReads();
        const removed = await wtService.removeDeletedToDirectoryFiles(repoRoot);
        expect(removed).toEqual(['deleted.txt']);
        expect(await filter.countReads()).toBe(0);
        await expect(
          fs.lstat(path.join(repoRoot, 'deleted.txt')),
        ).rejects.toThrow();
      } finally {
        await defaultGitShadowIndexCache.clear();
        await fs.rm(worktreeParent, { recursive: true, force: true });
        await fs.rm(filter.filterDir, { recursive: true, force: true });
      }
    },
  );
});
