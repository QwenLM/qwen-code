/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearRepoTopLevelCacheForTesting,
  createRepoTopLevelCache,
  getCachedRepoTopLevel,
} from './repo-top-level-cache.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const realDir = await fs.realpath(dir);
  tempDirs.push(realDir);
  return realDir;
}

afterEach(async () => {
  clearRepoTopLevelCacheForTesting();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('repo-top-level-cache', () => {
  it('caches repo top-level hits across file edits and HEAD switches, and invalidates when .git or .git/HEAD disappears', async () => {
    const repo = await makeTempDir('repo-cache-dir-');
    const subDir = path.join(repo, 'packages', 'app');
    await fs.mkdir(path.join(repo, '.git'), { recursive: true });
    await fs.writeFile(
      path.join(repo, '.git', 'HEAD'),
      'ref: refs/heads/main\n',
    );
    await fs.mkdir(subDir, { recursive: true });

    const load = vi.fn<() => Promise<string | null>>(async () => repo);
    const cache = createRepoTopLevelCache({ load });

    expect(await cache.get(subDir)).toBe(repo);
    expect(await cache.get(subDir)).toBe(repo);
    expect(load).toHaveBeenCalledTimes(1);

    // Ordinary workspace edits and branch HEAD rewrites keep the cache warm.
    await fs.writeFile(path.join(subDir, 'index.ts'), 'export const x = 1;\n');
    await fs.writeFile(
      path.join(repo, '.git', 'HEAD'),
      'ref: refs/heads/feature-branch\n',
    );
    expect(await cache.get(subDir)).toBe(repo);
    expect(load).toHaveBeenCalledTimes(1);

    // Removing .git/HEAD invalidates the entry immediately.
    await fs.rm(path.join(repo, '.git', 'HEAD'));
    load.mockResolvedValueOnce(null);
    expect(await cache.get(subDir)).toBeNull();
    expect(load).toHaveBeenCalledTimes(2);

    // Removing .git completely and re-resolving still refreshes cleanly.
    await fs.rm(path.join(repo, '.git'), { recursive: true, force: true });
    load.mockResolvedValueOnce(null);
    expect(await cache.get(subDir)).toBeNull();
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('invalidates linked worktree .git gitfile entries when gitfile content or gitdir target changes', async () => {
    const base = await makeTempDir('repo-cache-wt-');
    const mainGitDirA = path.join(base, 'main-git', 'worktrees', 'wt-a');
    const mainGitDirB = path.join(base, 'main-git', 'worktrees', 'wt-b');
    const wtDir = path.join(base, 'checkout');
    await fs.mkdir(mainGitDirA, { recursive: true });
    await fs.writeFile(
      path.join(mainGitDirA, 'HEAD'),
      'ref: refs/heads/wt-a\n',
    );
    await fs.mkdir(mainGitDirB, { recursive: true });
    await fs.writeFile(
      path.join(mainGitDirB, 'HEAD'),
      'ref: refs/heads/wt-b\n',
    );
    await fs.mkdir(wtDir, { recursive: true });
    await fs.writeFile(path.join(wtDir, '.git'), `gitdir: ${mainGitDirA}\n`);

    const load = vi.fn<() => Promise<string | null>>(async () => wtDir);
    const cache = createRepoTopLevelCache({ load });

    expect(await cache.get(wtDir)).toBe(wtDir);
    expect(await cache.get(wtDir)).toBe(wtDir);
    expect(load).toHaveBeenCalledTimes(1);

    // Rewriting the gitfile with the exact same byte length invalidates.
    await fs.writeFile(path.join(wtDir, '.git'), `gitdir: ${mainGitDirB}\n`);
    expect(await cache.get(wtDir)).toBe(wtDir);
    expect(load).toHaveBeenCalledTimes(2);

    // Removing the referenced gitdir metadata directory invalidates.
    await fs.rm(mainGitDirB, { recursive: true, force: true });
    load.mockResolvedValueOnce(null);
    expect(await cache.get(wtDir)).toBeNull();
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('invalidates when a nested .git repository is initialized inside a cached subdirectory', async () => {
    const outer = await makeTempDir('repo-cache-nested-');
    const inner = path.join(outer, 'nested');
    await fs.mkdir(path.join(outer, '.git'), { recursive: true });
    await fs.writeFile(
      path.join(outer, '.git', 'HEAD'),
      'ref: refs/heads/main\n',
    );
    await fs.mkdir(inner, { recursive: true });

    let currentTop = outer;
    const load = vi.fn(async () => currentTop);
    const cache = createRepoTopLevelCache({ load });

    expect(await cache.get(inner)).toBe(outer);
    expect(await cache.get(inner)).toBe(outer);
    expect(load).toHaveBeenCalledTimes(1);

    await fs.mkdir(path.join(inner, '.git'), { recursive: true });
    await fs.writeFile(
      path.join(inner, '.git', 'HEAD'),
      'ref: refs/heads/main\n',
    );
    currentTop = inner;

    expect(await cache.get(inner)).toBe(inner);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('caches null for non-git workspaces only when no .git exists, and invalidates after git init', async () => {
    const dir = await makeTempDir('repo-cache-nongit-');
    const load = vi.fn<() => Promise<string | null>>(async () => null);
    const cache = createRepoTopLevelCache({ load });

    expect(await cache.get(dir)).toBeNull();
    expect(await cache.get(dir)).toBeNull();
    expect(load).toHaveBeenCalledTimes(1);

    await fs.mkdir(path.join(dir, '.git'), { recursive: true });
    await fs.writeFile(
      path.join(dir, '.git', 'HEAD'),
      'ref: refs/heads/main\n',
    );
    load.mockResolvedValueOnce(dir);

    expect(await cache.get(dir)).toBe(dir);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('does not cache transient null when a .git entry exists or when loader rejects', async () => {
    const repo = await makeTempDir('repo-cache-transient-');
    await fs.mkdir(path.join(repo, '.git'), { recursive: true });
    await fs.writeFile(
      path.join(repo, '.git', 'HEAD'),
      'ref: refs/heads/main\n',
    );

    const load = vi
      .fn<() => Promise<string | null>>()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('transient spawn failure'))
      .mockResolvedValueOnce(repo);
    const cache = createRepoTopLevelCache({ load });

    // Transient null while .git exists is never cached.
    expect(await cache.get(repo)).toBeNull();
    // Rejected load is never cached.
    await expect(cache.get(repo)).rejects.toThrow('transient spawn failure');
    // Subsequent valid result succeeds and is cached.
    expect(await cache.get(repo)).toBe(repo);
    expect(await cache.get(repo)).toBe(repo);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('enforces bounded LRU eviction and TTL expiry, and skips non-existent or symlinked paths', async () => {
    const root = await makeTempDir('repo-cache-lru-');
    const repos = await Promise.all(
      ['a', 'b', 'c'].map(async (name) => {
        const dir = path.join(root, name);
        await fs.mkdir(path.join(dir, '.git'), { recursive: true });
        await fs.writeFile(
          path.join(dir, '.git', 'HEAD'),
          'ref: refs/heads/main\n',
        );
        return dir;
      }),
    );
    const symlinkRepo = path.join(root, 'sym-a');
    await fs.symlink(repos[0]!, symlinkRepo);

    let nowMs = 1_000;
    const load = vi.fn(async (cwd: string) => cwd);
    const cache = createRepoTopLevelCache({
      maxEntries: 2,
      ttlMs: 5_000,
      now: () => nowMs,
      load,
    });

    await cache.get(repos[0]!);
    await cache.get(repos[1]!);
    // Touch repos[0] so repos[1] becomes the LRU victim.
    await cache.get(repos[0]!);
    await cache.get(repos[2]!);
    expect(cache.size()).toBe(2);
    expect(load).toHaveBeenCalledTimes(3);

    // repos[0] stays warm; repos[1] was evicted and reloads.
    await cache.get(repos[0]!);
    expect(load).toHaveBeenCalledTimes(3);
    await cache.get(repos[1]!);
    expect(load).toHaveBeenCalledTimes(4);

    // TTL expiry forces reload even when .git is untouched.
    nowMs += 5_001;
    await cache.get(repos[1]!);
    expect(load).toHaveBeenCalledTimes(5);

    // Symlinked and non-existent workspaces bypass caching safely.
    await cache.get(symlinkRepo);
    await cache.get(symlinkRepo);
    await cache.get(path.join(root, 'does-not-exist'));
    expect(load).toHaveBeenCalledTimes(8);
  });

  it('resolves a real git repository via getCachedRepoTopLevel and invalidates when .git is removed', async () => {
    const repo = await makeTempDir('repo-cache-real-git-');
    execFileSync('git', ['init', '-q', repo]);
    const subDir = path.join(repo, 'src');
    await fs.mkdir(subDir, { recursive: true });

    const first = await getCachedRepoTopLevel(subDir);
    expect(first).toBe(repo);
    const second = await getCachedRepoTopLevel(subDir);
    expect(second).toBe(repo);

    await fs.rm(path.join(repo, '.git'), { recursive: true, force: true });
    expect(await getCachedRepoTopLevel(subDir)).toBeNull();
  });
});
