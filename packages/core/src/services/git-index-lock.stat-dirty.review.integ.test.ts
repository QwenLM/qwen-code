/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GitShadowIndexCache,
  defaultGitShadowIndexCache,
} from './git-shadow-index-cache.js';
import {
  GitWorktreeService,
  carryApplyErrorDetection,
} from './gitWorktreeService.js';
import { captureStashCreateSafe } from './git-index-lock.js';

describe('captureStashCreateSafe / GitWorktreeService review hardening', () => {
  let repoRoot: string;

  const runGit = (args: string[], cwd = repoRoot): string =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });

  const waitForFreshSecondStart = async (): Promise<void> => {
    await new Promise((resolve) =>
      setTimeout(resolve, 1000 - (Date.now() % 1000) + 25),
    );
  };

  beforeEach(async () => {
    repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-review-int-'));
    runGit(['init', '-b', 'main']);
    runGit(['config', 'user.email', 'test@example.com']);
    runGit(['config', 'user.name', 'Test User']);
    runGit(['config', 'commit.gpgsign', 'false']);
    runGit(['config', 'core.hooksPath', path.join(repoRoot, '.git', 'hooks')]);
    runGit(['config', 'index.version', '2']);
    await fs.writeFile(path.join(repoRoot, 'tracked.txt'), 'base\n');
    await fs.writeFile(path.join(repoRoot, 'other.txt'), 'other-base\n');
    runGit(['add', '.']);
    runGit(['commit', '--no-verify', '-m', 'init']);
  });

  afterEach(async () => {
    await defaultGitShadowIndexCache.clear();
    await fs.rm(repoRoot, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')(
    'warm stable cache still carries an old-mtime cp -p overwrite into a worktree',
    async () => {
      const oldSeconds = Math.floor(Date.now() / 1000) - 3600;
      const outsideDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-review-p1-'),
      );
      const keepFile = path.join(outsideDir, 'base.txt');
      const editFile = path.join(outsideDir, 'edit.txt');
      const trackedPath = path.join(repoRoot, 'tracked.txt');
      try {
        await fs.writeFile(keepFile, 'base\n');
        await fs.writeFile(editFile, 'edit\n');
        await fs.utimes(keepFile, oldSeconds, oldSeconds);
        await fs.utimes(editFile, oldSeconds, oldSeconds);

        execFileSync('cp', ['-p', keepFile, trackedPath], { stdio: 'pipe' });
        await waitForFreshSecondStart();
        const service = new GitWorktreeService(repoRoot);
        expect(await service.createStashSnapshot(repoRoot)).toBe('');
        expect(defaultGitShadowIndexCache.size).toBe(1);

        execFileSync('cp', ['-p', editFile, trackedPath], { stdio: 'pipe' });
        const snapshot = await service.createStashSnapshot(repoRoot);
        expect(snapshot).toMatch(/^[0-9a-f]{40}$/);
        expect(runGit(['show', `${snapshot}:tracked.txt`])).toBe('edit\n');

        const created = await service.createUserWorktree(
          'warm-spoof-content',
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
        await fs.rm(outsideDir, { recursive: true, force: true });
      }
    },
  );

  it('does not populate the shadow cache on a stat-fresh repo', async () => {
    const cacheBase = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-review-lazy-'),
    );
    const shadowCache = new GitShadowIndexCache({ baseDir: cacheBase });
    try {
      const result = await captureStashCreateSafe(
        repoRoot,
        carryApplyErrorDetection,
        { shadowCache },
      );
      expect(result).toEqual({
        stashCommit: '',
        captureError: null,
        gitLock: null,
        statRefreshRecovered: false,
        fromShadowCache: false,
      });
      expect(shadowCache.size).toBe(0);
      expect(await fs.readdir(cacheBase)).toEqual([]);
    } finally {
      await shadowCache.clear();
      await fs.rm(cacheBase, { recursive: true, force: true });
    }
  });

  it('re-stores the shadow cache after a warm-cache stat refresh and then hits cleanly', async () => {
    const cacheBase = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-review-restore-'),
    );
    const shadowCache = new GitShadowIndexCache({ baseDir: cacheBase });
    const trackedPath = path.join(repoRoot, 'tracked.txt');
    try {
      const oldSeconds = Math.floor(Date.now() / 1000) - 360;
      await fs.utimes(trackedPath, oldSeconds, oldSeconds);
      await waitForFreshSecondStart();
      const warm = await captureStashCreateSafe(
        repoRoot,
        carryApplyErrorDetection,
        { shadowCache },
      );
      expect(warm.statRefreshRecovered).toBe(true);
      expect(shadowCache.size).toBe(1);

      await waitForFreshSecondStart();
      await fs.utimes(trackedPath, oldSeconds - 60, oldSeconds - 60);
      await waitForFreshSecondStart();
      const recovered = await captureStashCreateSafe(
        repoRoot,
        carryApplyErrorDetection,
        { shadowCache },
      );
      expect(recovered).toEqual({
        stashCommit: '',
        captureError: null,
        gitLock: null,
        statRefreshRecovered: true,
        fromShadowCache: true,
      });
      expect(shadowCache.size).toBe(1);

      const cached = await captureStashCreateSafe(
        repoRoot,
        carryApplyErrorDetection,
        { shadowCache },
      );
      expect(cached).toEqual({
        stashCommit: '',
        captureError: null,
        gitLock: null,
        statRefreshRecovered: false,
        fromShadowCache: true,
      });
    } finally {
      await shadowCache.clear();
      await fs.rm(cacheBase, { recursive: true, force: true });
    }
  });

  it('carries a tracked file replaced by a directory when the shadow cache is warm', async () => {
    await fs.writeFile(path.join(repoRoot, 'x'), 'tracked-file\n');
    runGit(['add', 'x']);
    runGit(['commit', '--no-verify', '-m', 'add x']);
    const oldSeconds = Math.floor(Date.now() / 1000) - 360;
    await fs.utimes(path.join(repoRoot, 'tracked.txt'), oldSeconds, oldSeconds);
    await waitForFreshSecondStart();
    const service = new GitWorktreeService(repoRoot);
    expect(await service.createStashSnapshot(repoRoot)).toBe('');
    expect(defaultGitShadowIndexCache.size).toBe(1);

    await fs.rm(path.join(repoRoot, 'x'));
    await fs.mkdir(path.join(repoRoot, 'x'));
    await fs.writeFile(path.join(repoRoot, 'x', 'y.txt'), 'nested\n');
    await fs.writeFile(path.join(repoRoot, 'ok.txt'), 'ok\n');

    const created = await service.createUserWorktree('warm-filetodir', 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(created.success).toBe(true);
    const wt = created.worktree!.path;
    expect((await fs.lstat(path.join(wt, 'x'))).isDirectory()).toBe(true);
    expect(await fs.readFile(path.join(wt, 'x', 'y.txt'), 'utf8')).toBe(
      'nested\n',
    );
    expect(await fs.readFile(path.join(wt, 'ok.txt'), 'utf8')).toBe('ok\n');
    expect(created.carriedPaths).toContain('x');
    expect(created.carriedPaths).toContain('x/y.txt');
  });

  it('rejects createStashSnapshot on a held index.lock without leaking the absolute path and recovers after removal', async () => {
    const lockPath = path.join(repoRoot, '.git', 'index.lock');
    await fs.writeFile(lockPath, '');
    const service = new GitWorktreeService(repoRoot);
    let message = '';
    try {
      await service.createStashSnapshot(repoRoot);
      throw new Error('expected createStashSnapshot to reject');
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('.git/index.lock');
    expect(message).not.toContain(repoRoot);

    await fs.rm(lockPath);
    expect(await service.createStashSnapshot(repoRoot)).toBe('');
  });

  it.skipIf(process.platform === 'win32')(
    'does not cache a refresh whose scan began in an entry second and finished after an overwrite',
    async () => {
      const filterDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-review-pause-filter-'),
      );
      const cacheBase = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-review-scan-window-cache-'),
      );
      const outsideDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-review-scan-window-outside-'),
      );
      const shadowCache = new GitShadowIndexCache({ baseDir: cacheBase });
      const startedPath = path.join(filterDir, 'started');
      const releasePath = path.join(filterDir, 'release');
      const cleanScript = path.join(filterDir, 'clean.sh');
      const aPath = path.join(repoRoot, 'a.txt');
      const bPath = path.join(repoRoot, 'b.txt');
      const baseFile = path.join(outsideDir, 'base.txt');
      const editFile = path.join(outsideDir, 'edit.txt');
      let pendingCapture: ReturnType<typeof captureStashCreateSafe> | undefined;
      try {
        await fs.writeFile(aPath, 'base\n');
        await fs.writeFile(bPath, 'payload\n');
        await fs.writeFile(
          path.join(repoRoot, '.gitattributes'),
          'b.txt filter=pause\n',
        );
        runGit(['add', '.']);
        runGit(['commit', '--no-verify', '-m', 'add scan-window fixtures']);

        await fs.writeFile(
          cleanScript,
          `#!/bin/sh\ntouch "${startedPath}"\nwhile [ ! -f "${releasePath}" ]; do sleep 0.05; done\ncat\n`,
        );
        await fs.chmod(cleanScript, 0o755);
        runGit(['config', 'filter.pause.clean', cleanScript]);
        runGit(['config', 'filter.pause.smudge', 'cat']);

        const oldSeconds = Math.floor(Date.now() / 1000) - 3600;
        await fs.writeFile(baseFile, 'base\n');
        await fs.writeFile(editFile, 'edit\n');
        await fs.utimes(baseFile, oldSeconds, oldSeconds);
        await fs.utimes(editFile, oldSeconds, oldSeconds);

        let prepared = false;
        for (let attempt = 0; attempt < 5 && !prepared; attempt++) {
          await shadowCache.clear();
          await fs.writeFile(releasePath, '');
          runGit(['reset', '--hard', 'HEAD']);
          await fs.rm(startedPath, { force: true });
          await fs.rm(releasePath, { force: true });
          await waitForFreshSecondStart();
          const secondStart = Math.floor(Date.now() / 1000);
          execFileSync('cp', ['-p', baseFile, aPath], { stdio: 'pipe' });
          const inodeBefore = (await fs.lstat(aPath)).ino;
          const touchedAt = Date.now() / 1000;
          await fs.utimes(bPath, touchedAt, touchedAt);

          pendingCapture = captureStashCreateSafe(
            repoRoot,
            carryApplyErrorDetection,
            { shadowCache },
          );
          const waitDeadline = Date.now() + 1000;
          let filterStarted = false;
          while (Date.now() < waitDeadline) {
            filterStarted = await fs
              .access(startedPath)
              .then(() => true)
              .catch(() => false);
            if (filterStarted) break;
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          if (!filterStarted || Math.floor(Date.now() / 1000) !== secondStart) {
            await fs.writeFile(releasePath, '');
            await pendingCapture;
            pendingCapture = undefined;
            continue;
          }

          execFileSync('cp', ['-p', editFile, aPath], { stdio: 'pipe' });
          const inodeAfter = (await fs.lstat(aPath)).ino;
          if (
            Math.floor(Date.now() / 1000) !== secondStart ||
            inodeAfter !== inodeBefore
          ) {
            await fs.writeFile(releasePath, '');
            await pendingCapture;
            pendingCapture = undefined;
            continue;
          }

          // Hold the clean filter until the next second so the refreshed index
          // is written strictly later than the entries scanned in secondStart.
          await waitForFreshSecondStart();
          await fs.writeFile(releasePath, '');
          const captured = await pendingCapture;
          pendingCapture = undefined;
          expect(captured.captureError).toBeNull();
          expect(captured.statRefreshRecovered).toBe(true);
          expect(captured.stashCommit).toBe('');
          expect(shadowCache.size).toBe(0);
          expect(
            runGit(['--no-optional-locks', 'status', '--porcelain']),
          ).toContain('a.txt');
          prepared = true;
        }
        expect(prepared).toBe(true);

        await waitForFreshSecondStart();
        const after = await captureStashCreateSafe(
          repoRoot,
          carryApplyErrorDetection,
          { shadowCache },
        );
        expect(after.captureError).toBeNull();
        expect(after.fromShadowCache).toBe(false);
        expect(after.stashCommit).toMatch(/^[0-9a-f]{40}$/);
        expect(runGit(['show', `${after.stashCommit}:a.txt`])).toBe('edit\n');

        const service = new GitWorktreeService(repoRoot);
        const created = await service.createUserWorktree(
          'scan-window-edit',
          'main',
          { detached: true, carryDirtyState: true },
        );
        expect(created.success).toBe(true);
        expect(
          await fs.readFile(path.join(created.worktree!.path, 'a.txt'), 'utf8'),
        ).toBe('edit\n');
      } finally {
        await fs.writeFile(releasePath, '').catch(() => {});
        if (pendingCapture) {
          await pendingCapture.catch(() => {});
        }
        await shadowCache.clear();
        await fs.rm(cacheBase, { recursive: true, force: true });
        await fs.rm(filterDir, { recursive: true, force: true });
        await fs.rm(outsideDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'bypasses shadow caching when core.trustctime is a Git-false numeric value like 00',
    async () => {
      runGit(['config', 'core.trustctime', '00']);
      const oldSeconds = Math.floor(Date.now() / 1000) - 3600;
      const outsideDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-review-trustctime-00-'),
      );
      const cacheBase = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-review-trustctime-00-cache-'),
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
        await waitForFreshSecondStart();
        const warm = await captureStashCreateSafe(
          repoRoot,
          carryApplyErrorDetection,
          { shadowCache },
        );
        expect(warm.captureError).toBeNull();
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
          'edit\n',
        );
      } finally {
        await shadowCache.clear();
        await fs.rm(cacheBase, { recursive: true, force: true });
        await fs.rm(outsideDir, { recursive: true, force: true });
      }
    },
  );
});
