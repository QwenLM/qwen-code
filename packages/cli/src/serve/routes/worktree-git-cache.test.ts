/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs, {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitWorkingTreeStatus } from '@qwen-code/qwen-code-core';
import {
  clearGitIgnoredCacheForTesting,
  getGitIgnoredPaths,
  GIT_IGNORED_CACHE_TTL_MS,
} from '../server/git-ignored.js';
import {
  invalidateWorktreeGitCache,
  readWorktreeGitMetaFingerprint,
  registerWorktreeGitCache,
  WORKTREE_GIT_CACHE_TTL_MS,
  WorktreeGitCache,
} from './worktree-git-cache.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}

function makeStatus(branch: string, staged = 0): GitWorkingTreeStatus {
  return {
    branch,
    hasHead: true,
    detached: false,
    staged,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    hasUpstream: false,
    ahead: 0,
    behind: 0,
    stashCount: 0,
    operation: undefined,
  };
}

describe('worktree-git-cache metadata fingerprinting & invalidation', () => {
  let repo: string;
  let worktree: string;

  beforeEach(() => {
    clearGitIgnoredCacheForTesting();
    repo = mkdtempSync(join(tmpdir(), 'wt-git-cache-repo-'));
    worktree = join(repo, '..', `${repo.split('/').at(-1)}-wt`);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 't@example.com');
    git(repo, 'config', 'user.name', 't');
    writeFileSync(join(repo, 'a.txt'), 'v1\n');
    git(repo, 'add', 'a.txt');
    git(repo, 'commit', '-q', '-m', 'init');
    git(repo, 'worktree', 'add', '-q', '-b', 'feature', worktree);
  });

  afterEach(() => {
    clearGitIgnoredCacheForTesting();
    vi.restoreAllMocks();
    try {
      git(repo, 'worktree', 'remove', '--force', worktree);
    } catch {
      // already cleaned
    }
    rmSync(worktree, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  it('reuses cached status across the 10s TTL window and invalidates immediately on index, commit, branch, and stash changes', async () => {
    const cache = new WorktreeGitCache();
    let loads = 0;
    const load = async () => ({
      status: makeStatus(`load-${++loads}`),
      computedAt: Date.now(),
    });

    const s1 = await cache.getStatus(worktree, load);
    const s2 = await cache.getStatus(worktree, load);
    expect(s1.status?.branch).toBe('load-1');
    expect(s2.status?.branch).toBe('load-1');
    expect(loads).toBe(1);
    expect(WORKTREE_GIT_CACHE_TTL_MS).toBe(10_000);

    // 1) Staging a file mutates .git/index -> immediate miss.
    writeFileSync(join(worktree, 'b.txt'), 'staged\n');
    git(worktree, 'add', 'b.txt');
    const afterAdd = await cache.getStatus(worktree, load);
    expect(afterAdd.status?.branch).toBe('load-2');
    expect(loads).toBe(2);

    // 2) Empty commit mutates current branch ref / logs/HEAD -> immediate miss.
    git(worktree, 'commit', '-q', '--allow-empty', '-m', 'empty');
    const afterCommit = await cache.getStatus(worktree, load);
    expect(afterCommit.status?.branch).toBe('load-3');
    expect(loads).toBe(3);

    // 3) Branch switch mutates HEAD -> immediate miss.
    git(worktree, 'checkout', '-q', '-b', 'feature-2');
    const afterCheckout = await cache.getStatus(worktree, load);
    expect(afterCheckout.status?.branch).toBe('load-4');
    expect(loads).toBe(4);

    // 4) Stash mutates refs/stash -> immediate miss.
    writeFileSync(join(worktree, 'a.txt'), 'dirty\n');
    git(worktree, 'stash', 'push', '-q', '-m', 'wip');
    const afterStash = await cache.getStatus(worktree, load);
    expect(afterStash.status?.branch).toBe('load-5');
    expect(loads).toBe(5);
  });

  it('invalidateWorktreeGitCache invalidates registered caches and the epoch guard prevents stale in-flight write-back', async () => {
    const cache = new WorktreeGitCache();
    registerWorktreeGitCache(cache);
    let releaseSlow!: () => void;
    let slowStarted!: () => void;
    const started = new Promise<void>((r) => {
      slowStarted = r;
    });
    const gate = new Promise<void>((r) => {
      releaseSlow = r;
    });

    let call = 0;
    const slowPromise = cache.getStatus(worktree, async () => {
      call += 1;
      slowStarted();
      await gate;
      return { status: makeStatus(`slow-${call}`), computedAt: Date.now() };
    });

    await started;
    await invalidateWorktreeGitCache(worktree);
    releaseSlow();
    const slowRes = await slowPromise;
    expect(slowRes.status?.branch).toBe('slow-1');

    // Because invalidation bumped the epoch mid-flight, slow-1 was NOT cached.
    const freshRes = await cache.getStatus(worktree, async () => ({
      status: makeStatus(`fresh-${++call}`),
      computedAt: Date.now(),
    }));
    expect(freshRes.status?.branch).toBe('fresh-2');
  });

  it('performs zero synchronous fs calls during fingerprint read, status lookup, and invalidation', async () => {
    const cache = new WorktreeGitCache();
    const syncSpies = [
      vi.spyOn(fs, 'statSync'),
      vi.spyOn(fs, 'lstatSync'),
      vi.spyOn(fs, 'readFileSync'),
      vi.spyOn(fs, 'realpathSync'),
      vi.spyOn(fs, 'readdirSync'),
    ];

    const fp = await readWorktreeGitMetaFingerprint(worktree);
    expect(fp.kind).toBe('ok');
    await cache.getStatus(worktree, async () => ({
      status: makeStatus('feature'),
      computedAt: Date.now(),
    }));
    await cache.invalidate(worktree);

    for (const spy of syncSpies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it('invalidates immediately when the upstream remote-tracking ref advances (background fetch)', async () => {
    const bare = mkdtempSync(join(tmpdir(), 'wt-git-upstream-bare-'));
    const other = mkdtempSync(join(tmpdir(), 'wt-git-upstream-other-'));
    try {
      git(bare, 'init', '--bare', '-q', '-b', 'main');
      git(repo, 'remote', 'add', 'origin', bare);
      git(repo, 'push', '-q', '-u', 'origin', 'main');

      const clone = join(other, 'clone');
      git(other, 'clone', '-q', '--branch', 'main', bare, clone);
      git(clone, 'config', 'user.email', 't@example.com');
      git(clone, 'config', 'user.name', 't');
      writeFileSync(join(clone, 'next.txt'), 'next\n');
      git(clone, 'add', 'next.txt');
      git(clone, 'commit', '-q', '-m', 'next');
      git(clone, 'push', '-q', 'origin', 'HEAD:main');

      const cache = new WorktreeGitCache();
      let loads = 0;
      const load = async () => ({
        status: makeStatus(`upstream-${++loads}`),
        computedAt: Date.now(),
      });

      await cache.getStatus(repo, load);
      expect(loads).toBe(1);

      // Background fetch advances refs/remotes/origin/main outside the
      // daemon's write routes; the fingerprint must notice immediately.
      git(repo, 'fetch', '-q', 'origin');
      const afterFetch = await cache.getStatus(repo, load);
      expect(loads).toBe(2);
      expect(afterFetch.status?.branch).toBe('upstream-2');
    } finally {
      rmSync(other, { recursive: true, force: true });
      rmSync(bare, { recursive: true, force: true });
    }
  });

  it('memoizes the derived upstream path so warm hits do not re-read git config', async () => {
    git(repo, 'config', 'branch.main.remote', 'origin');
    git(repo, 'config', 'branch.main.merge', 'refs/heads/main');
    const cache = new WorktreeGitCache();
    let loads = 0;
    const load = async () => ({
      status: makeStatus(`memo-${++loads}`),
      computedAt: Date.now(),
    });
    await cache.getStatus(repo, load);
    expect(loads).toBe(1);

    const openSpy = vi.spyOn(fs.promises, 'open');
    await cache.getStatus(repo, load);
    expect(loads).toBe(1);
    const configOpens = openSpy.mock.calls.filter(([p]) => {
      const s = String(p);
      return s.endsWith('/config') || s.endsWith('config.worktree');
    }).length;
    expect(configOpens).toBe(0);
  });

  it('invalidates immediately when each git operation sentinel appears and disappears alone', async () => {
    const cache = new WorktreeGitCache();
    let loads = 0;
    const load = async () => ({
      status: makeStatus(`sentinel-${++loads}`),
      computedAt: Date.now(),
    });
    await cache.getStatus(repo, load);
    expect(loads).toBe(1);
    const gitDir = git(repo, 'rev-parse', '--absolute-git-dir');
    for (const sentinel of [
      'MERGE_HEAD',
      'REBASE_HEAD',
      'CHERRY_PICK_HEAD',
      'REVERT_HEAD',
      'BISECT_LOG',
    ]) {
      const sentinelPath = join(gitDir, sentinel);
      const before = loads;
      writeFileSync(sentinelPath, `${'a'.repeat(40)}\n`);
      await cache.getStatus(repo, load);
      expect(loads).toBe(before + 1);
      rmSync(sentinelPath, { force: true });
      await cache.getStatus(repo, load);
      expect(loads).toBe(before + 2);
    }
  });

  it('keeps cached status for purely unstaged edits within the TTL and reloads after expiry', async () => {
    const cache = new WorktreeGitCache();
    let loads = 0;
    const load = async () => ({
      status: makeStatus(`ttl-${++loads}`),
      computedAt: Date.now(),
    });
    await cache.getStatus(repo, load);
    expect(loads).toBe(1);
    const afterFirst = Date.now();

    // Purely unstaged working-tree edit: documented to stay cached until TTL.
    writeFileSync(join(repo, 'a.txt'), 'unstaged edit\n');
    const cached = await cache.getStatus(repo, load);
    expect(loads).toBe(1);
    expect(cached.status?.branch).toBe('ttl-1');

    const nowSpy = vi
      .spyOn(Date, 'now')
      .mockReturnValue(afterFirst + WORKTREE_GIT_CACHE_TTL_MS + 1);
    try {
      await cache.getStatus(repo, load);
      expect(loads).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('derives the upstream ref from legacy [branch.x], case-variant headers, inline comments, and remote "."', async () => {
    const headSha = git(repo, 'rev-parse', 'HEAD');
    const nextSha = git(repo, 'commit-tree', `${headSha}^{tree}`, '-m', 'next');
    const configPath = join(repo, '.git', 'config');
    const runCase = async (
      configText: string,
      upstreamRef: string,
      label: string,
    ) => {
      fs.writeFileSync(configPath, configText);
      git(repo, 'update-ref', upstreamRef, headSha);
      const cache = new WorktreeGitCache();
      let loads = 0;
      const load = async () => ({
        status: makeStatus(`${label}-${++loads}`),
        computedAt: Date.now(),
      });
      await cache.getStatus(repo, load);
      expect(loads).toBe(1);
      git(repo, 'update-ref', upstreamRef, nextSha);
      await cache.getStatus(repo, load);
      expect(loads).toBe(2);
    };
    const baseConfig = fs.readFileSync(configPath, 'utf8');

    try {
      const standard = `${baseConfig}\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n`;
      await runCase(
        standard.replace('[branch "main"]', '[branch.main]'),
        'refs/remotes/origin/main',
        'legacy',
      );
      await runCase(
        standard.replace('[branch "main"]', '[Branch "main"]'),
        'refs/remotes/origin/main',
        'case',
      );
      await runCase(
        standard.replace(
          'remote = origin',
          'remote = origin # trailing comment',
        ),
        'refs/remotes/origin/main',
        'comment',
      );
      const localUpstream = `${baseConfig}\n[branch "main"]\n\tremote = .\n\tmerge = refs/heads/upstream-local\n`;
      await runCase(localUpstream, 'refs/heads/upstream-local', 'dot-remote');
      // First branch.<name>.merge wins, matching git's @{upstream}.
      const octopus = `${baseConfig}\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/other\n\tmerge = refs/heads/main\n`;
      await runCase(octopus, 'refs/remotes/origin/other', 'first-merge');
    } finally {
      fs.writeFileSync(configPath, baseConfig);
    }
  });

  it('derives the upstream ref from per-worktree config.worktree', async () => {
    const gitDir = git(worktree, 'rev-parse', '--absolute-git-dir');
    const headSha = git(worktree, 'rev-parse', 'HEAD');
    const nextSha = git(
      repo,
      'commit-tree',
      `${headSha}^{tree}`,
      '-m',
      'next-wt',
    );
    writeFileSync(
      join(gitDir, 'config.worktree'),
      '[branch "feature"]\n\tremote = origin\n\tmerge = refs/heads/feature\n',
    );
    git(repo, 'update-ref', 'refs/remotes/origin/feature', headSha);
    const cache = new WorktreeGitCache();
    let loads = 0;
    const load = async () => ({
      status: makeStatus(`wtconfig-${++loads}`),
      computedAt: Date.now(),
    });
    await cache.getStatus(worktree, load);
    expect(loads).toBe(1);
    git(repo, 'update-ref', 'refs/remotes/origin/feature', nextSha);
    await cache.getStatus(worktree, load);
    expect(loads).toBe(2);
  });

  it('fails closed without caching when .git is a symlink', async () => {
    const symlinkDir = mkdtempSync(join(tmpdir(), 'wt-git-symlink-'));
    try {
      fs.symlinkSync(join(repo, '.git'), join(symlinkDir, '.git'));
      const fp = await readWorktreeGitMetaFingerprint(symlinkDir);
      expect(fp.kind).toBe('unreadable');

      const cache = new WorktreeGitCache();
      let loads = 0;
      const load = async () => ({
        status: makeStatus(`sym-${++loads}`),
        computedAt: Date.now(),
      });
      await cache.getStatus(symlinkDir, load);
      await cache.getStatus(symlinkDir, load);
      expect(loads).toBe(2);
    } finally {
      rmSync(symlinkDir, { recursive: true, force: true });
    }
  });
});

describe('git-ignored 300s cache & single-flight coalescing', () => {
  let repo: string;
  let shimDir: string;

  beforeEach(() => {
    clearGitIgnoredCacheForTesting();
    repo = mkdtempSync(join(tmpdir(), 'git-ignored-coal-'));
    shimDir = mkdtempSync(join(tmpdir(), 'git-ignored-shim-'));
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, '.gitignore'), '*.log\n');
    writeFileSync(join(repo, 'a.log'), 'x\n');
    writeFileSync(join(repo, 'b.txt'), 'y\n');
  });

  afterEach(() => {
    clearGitIgnoredCacheForTesting();
    vi.restoreAllMocks();
    rmSync(repo, { recursive: true, force: true });
    rmSync(shimDir, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')(
    'coalesces concurrent identical uncached queries into one git spawn and keeps cache warm for 300s',
    async () => {
      expect(GIT_IGNORED_CACHE_TTL_MS).toBe(300_000);
      const realGit = execFileSync('which', ['git'], {
        encoding: 'utf8',
      }).trim();
      const logFile = join(shimDir, 'git.log');
      const shimPath = join(shimDir, 'git');
      writeFileSync(
        shimPath,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logFile}"\nsleep 0.7\nexec "${realGit}" "$@"\n`,
        { mode: 0o755 },
      );
      const env = {
        ...process.env,
        PATH: `${shimDir}:${process.env['PATH'] ?? ''}`,
      };

      const [r1, r2] = await Promise.all([
        getGitIgnoredPaths(repo, ['a.log', 'b.txt'], env),
        getGitIgnoredPaths(repo, ['b.txt', 'a.log'], env),
      ]);
      expect(r1).toEqual(['a.log']);
      expect(r2).toEqual(['a.log']);
      const spawnsAfterConcurrent = readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean);
      expect(spawnsAfterConcurrent).toHaveLength(1);

      // Still hits cache 60s later (well past the previous 10s TTL).
      const baseNow = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(baseNow + 60_000);
      const r3 = await getGitIgnoredPaths(repo, ['a.log', 'b.txt'], env);
      expect(r3).toEqual(['a.log']);
      const spawnsAfter60s = readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean);
      expect(spawnsAfter60s).toHaveLength(1);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'keeps shared probe alive when one of two concurrent callers aborts',
    async () => {
      const realGit = execFileSync('which', ['git'], {
        encoding: 'utf8',
      }).trim();
      const logFile = join(shimDir, 'git-abort.log');
      const shimPath = join(shimDir, 'git');
      writeFileSync(
        shimPath,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logFile}"\nsleep 1.5\nexec "${realGit}" "$@"\n`,
        { mode: 0o755 },
      );
      const env = {
        ...process.env,
        PATH: `${shimDir}:${process.env['PATH'] ?? ''}`,
      };

      const abortA = new AbortController();
      const pA = getGitIgnoredPaths(
        repo,
        ['a.log', 'b.txt'],
        env,
        abortA.signal,
      );
      const pB = getGitIgnoredPaths(repo, ['a.log', 'b.txt'], env);

      // Wait until the shared probe actually spawned, then give the second
      // waiter ample time to join before aborting the first caller.
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (
          existsSync(logFile) &&
          readFileSync(logFile, 'utf8').trim() !== ''
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      await new Promise((r) => setTimeout(r, 500));
      abortA.abort();

      const [resA, resB] = await Promise.all([pA, pB]);
      expect(resA).toEqual([]);
      expect(resB).toEqual(['a.log']);
      const spawns = readFileSync(logFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean);
      expect(spawns).toHaveLength(1);
    },
  );
});
