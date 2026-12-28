/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitBranchesResult } from '@qwen-code/qwen-code-core/utils/git-branches.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  clearGitBranchesCacheForTesting,
  getCachedGitBranches,
  GIT_BRANCHES_BUDGET_EXHAUSTED_TTL_MS,
  GIT_BRANCHES_CACHE_TTL_MS,
  GIT_BRANCHES_MAX_STAT_ENTRIES,
  invalidateGitBranchesCache,
} from './git-branches-cache.js';
import { registerWorkspaceQualifiedGitBranchRoutes } from './workspace-git-branches.js';

const tmpRoots: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function makeRepo(): string {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'qwen-git-branches-cache-'),
  );
  tmpRoots.push(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.hooksPath', path.join(dir, '.git', 'hooks'));
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'tag.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

function fakeResult(head: string, count: number): GitBranchesResult {
  return {
    local: [
      {
        name: head,
        isHead: true,
        ahead: 0,
        behind: 0,
        commitDate: count,
        commitSubject: `subject-${count}`,
      },
    ],
    remote: [],
    tags: [],
    recent: [],
    head,
    detached: false,
  };
}

describe('git-branches-cache', () => {
  beforeEach(() => {
    clearGitBranchesCacheForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearGitBranchesCacheForTesting();
    while (tmpRoots.length > 0) {
      const dir = tmpRoots.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves repeated reads from memory without invoking the fetcher again', async () => {
    const repo = makeRepo();
    let calls = 0;
    const fetcher = vi.fn(async () => fakeResult('main', ++calls));

    const first = await getCachedGitBranches(repo, undefined, fetcher);
    const second = await getCachedGitBranches(repo, undefined, fetcher);

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
  });

  it('coalesces concurrent reads for the same fingerprint (singleflight)', async () => {
    const repo = makeRepo();
    let resolveFetch!: (value: GitBranchesResult) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<GitBranchesResult>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const readdirSpy = vi.spyOn(fs.promises, 'readdir');
    const p1 = getCachedGitBranches(repo, undefined, fetcher);
    const p2 = getCachedGitBranches(repo, undefined, fetcher);
    // Wait until both concurrent calls have finished their async ref-tree walks
    // (refs/heads + refs/tags = 2 readdir calls per walk) so p2 attaches to
    // `inFlight` rather than hitting `cache` after `resolveFetch`.
    await vi.waitFor(() => {
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(readdirSpy.mock.calls.length).toBeGreaterThanOrEqual(4);
    });

    const value = fakeResult('main', 1);
    resolveFetch(value);
    await expect(Promise.all([p1, p2])).resolves.toEqual([value, value]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('invalidates immediately when branches, nested refs, HEAD, tags, packed-refs, or config change', async () => {
    const repo = makeRepo();
    let calls = 0;
    const fetcher = vi.fn(async () => fakeResult('main', ++calls));

    await getCachedGitBranches(repo, undefined, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Create a nested branch under refs/heads/feature/
    git(repo, 'branch', 'feature/one');
    await getCachedGitBranches(repo, undefined, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);

    // Switch HEAD to the new branch
    git(repo, 'checkout', '-q', 'feature/one');
    await getCachedGitBranches(repo, undefined, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(3);

    // Commit advances loose ref and logs/HEAD
    fs.writeFileSync(path.join(repo, 'b.txt'), 'two\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'second');
    await getCachedGitBranches(repo, undefined, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(4);

    // Create a tag
    git(repo, 'tag', 'v1.0.0');
    await getCachedGitBranches(repo, undefined, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(5);

    // Pack refs (rewrites packed-refs and prunes loose refs)
    git(repo, 'pack-refs', '--all');
    await getCachedGitBranches(repo, undefined, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(6);

    // Update repo config (e.g. remote.pushDefault)
    git(repo, 'config', 'remote.pushDefault', 'upstream');
    await getCachedGitBranches(repo, undefined, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(7);

    // Without further changes, cache hits again
    await getCachedGitBranches(repo, undefined, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(7);
  });

  it('invalidates across linked worktrees sharing the same commonDir (including symlinked repo paths) and blocks stale in-flight writes', async () => {
    const repo = makeRepo();
    const symParent = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-git-sym-parent-'),
    );
    tmpRoots.push(symParent);
    const symRepo = path.join(symParent, 'repo-link');
    fs.symlinkSync(repo, symRepo, 'dir');

    const wtDir = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-git-wt-')),
      'linked',
    );
    tmpRoots.push(path.dirname(wtDir));
    git(repo, 'worktree', 'add', '-q', '-b', 'wt-branch', wtDir);

    // Warm the cache through the symlinked primary path, then invalidate from
    // the linked worktree whose `.git` file stores the canonicalized path.
    let calls = 0;
    const warmFetcher = vi.fn(async () => fakeResult('main', ++calls));
    await getCachedGitBranches(symRepo, undefined, warmFetcher);
    expect(warmFetcher).toHaveBeenCalledTimes(1);
    await getCachedGitBranches(symRepo, undefined, warmFetcher);
    expect(warmFetcher).toHaveBeenCalledTimes(1);

    await invalidateGitBranchesCache(wtDir);
    await getCachedGitBranches(symRepo, undefined, warmFetcher);
    expect(warmFetcher).toHaveBeenCalledTimes(2);

    // Bidirectional real git mutations across linked worktrees invalidate
    // via commonDir fingerprint without calling `invalidateGitBranchesCache`.
    // Direction 1: warmed on symlinked primary repo -> commit in linked worktree.
    fs.writeFileSync(path.join(wtDir, 'wt-change.txt'), 'from worktree\n');
    git(wtDir, 'add', '.');
    git(wtDir, 'commit', '-q', '-m', 'worktree commit');
    await getCachedGitBranches(symRepo, undefined, warmFetcher);
    expect(warmFetcher).toHaveBeenCalledTimes(3);

    // Direction 2: warmed directly on linked worktree -> branch created in primary repo.
    const wtFetcher = vi.fn(async () => fakeResult('wt-branch', ++calls));
    await getCachedGitBranches(wtDir, undefined, wtFetcher);
    await getCachedGitBranches(wtDir, undefined, wtFetcher);
    expect(wtFetcher).toHaveBeenCalledTimes(1);

    git(repo, 'branch', 'from-primary');
    await getCachedGitBranches(wtDir, undefined, wtFetcher);
    expect(wtFetcher).toHaveBeenCalledTimes(2);

    // Also verify invalidation while a read is in flight blocks stale write-back.
    clearGitBranchesCacheForTesting();
    let resolveSlow!: (value: GitBranchesResult) => void;
    const slowFetcher = vi.fn(
      () =>
        new Promise<GitBranchesResult>((resolve) => {
          resolveSlow = resolve;
        }),
    );

    const slowRead = getCachedGitBranches(repo, undefined, slowFetcher);
    await vi.waitFor(() => {
      expect(slowFetcher).toHaveBeenCalledTimes(1);
    });

    // Generation bumps synchronously before the first await inside
    // invalidateGitBranchesCache, so resolving slowRead immediately must
    // still prevent stale write-back even before the invalidation promise settles.
    const invalidating = invalidateGitBranchesCache(wtDir);
    resolveSlow(fakeResult('main', ++calls));
    await Promise.all([slowRead, invalidating]);

    const freshFetcher = vi.fn(async () => fakeResult('main', ++calls));
    await getCachedGitBranches(repo, undefined, freshFetcher);
    expect(freshFetcher).toHaveBeenCalledTimes(1);
  });

  it('fails open without caching when loose refs exceed MAX_STAT_ENTRIES, memoizes the skip briefly, and recovers after packing', async () => {
    const repo = makeRepo();
    const headSha = git(repo, 'rev-parse', 'HEAD').trim();
    const headsDir = path.join(repo, '.git', 'refs', 'heads');
    for (let i = 0; i < GIT_BRANCHES_MAX_STAT_ENTRIES + 1; i += 1) {
      fs.writeFileSync(
        path.join(headsDir, `bulk-${String(i).padStart(4, '0')}`),
        `${headSha}\n`,
      );
    }

    let now = 2_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const readdirSpy = vi.spyOn(fs.promises, 'readdir');
    let calls = 0;
    const fetcher = vi.fn(async () => fakeResult('main', ++calls));

    // First read exhausts the stat budget and falls back to an uncached fetch.
    await getCachedGitBranches(repo, undefined, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    const readdirsAfterFirst = readdirSpy.mock.calls.length;
    expect(readdirsAfterFirst).toBeGreaterThan(0);

    // Second consecutive read stays uncached (never serves a truncated fingerprint)
    // and skips repeating the ref-tree walk while budget exhaustion is memoized.
    await getCachedGitBranches(repo, undefined, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(readdirSpy.mock.calls.length).toBe(readdirsAfterFirst);

    // After packing refs and letting the memoized skip TTL expire, normal caching resumes.
    git(repo, 'pack-refs', '--all');
    now += GIT_BRANCHES_BUDGET_EXHAUSTED_TTL_MS;
    await getCachedGitBranches(repo, undefined, fetcher);
    await getCachedGitBranches(repo, undefined, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(3);

    // Explicit invalidation clears budget exhaustion immediately without waiting for TTL.
    for (let i = 0; i < GIT_BRANCHES_MAX_STAT_ENTRIES + 1; i += 1) {
      fs.writeFileSync(
        path.join(headsDir, `bulk-inv-${String(i).padStart(4, '0')}`),
        `${headSha}\n`,
      );
    }
    await getCachedGitBranches(repo, undefined, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(4);

    git(repo, 'pack-refs', '--all');
    await invalidateGitBranchesCache(repo);
    await getCachedGitBranches(repo, undefined, fetcher);
    await getCachedGitBranches(repo, undefined, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it('expires cached entries after GIT_BRANCHES_CACHE_TTL_MS', async () => {
    const repo = makeRepo();
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    let calls = 0;
    const fetcher = vi.fn(async () => fakeResult('main', ++calls));

    await getCachedGitBranches(repo, undefined, fetcher);
    now += GIT_BRANCHES_CACHE_TTL_MS - 1;
    await getCachedGitBranches(repo, undefined, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);

    now += 1;
    await getCachedGitBranches(repo, undefined, fetcher);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('does not cache failed fetches or mix entries across distinct HOME values', async () => {
    const repo = makeRepo();
    const failingFetcher = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient lock error'))
      .mockResolvedValueOnce(fakeResult('main', 1));

    await expect(
      getCachedGitBranches(repo, undefined, failingFetcher),
    ).rejects.toThrow('transient lock error');
    await expect(
      getCachedGitBranches(repo, undefined, failingFetcher),
    ).resolves.toEqual(fakeResult('main', 1));
    expect(failingFetcher).toHaveBeenCalledTimes(2);

    clearGitBranchesCacheForTesting();
    const envFetcher = vi.fn(async () => fakeResult('main', 2));
    await getCachedGitBranches(repo, undefined, envFetcher);
    await getCachedGitBranches(repo, {}, envFetcher);
    await getCachedGitBranches(repo, { HOME: '/tmp/home-a' }, envFetcher);
    await getCachedGitBranches(repo, { HOME: '/tmp/home-b' }, envFetcher);
    expect(envFetcher).toHaveBeenCalledTimes(4);
  });

  it('serves cached GET /workspaces/:ws/git/branches and reflects POST branch creation immediately', async () => {
    const repo = makeRepo();
    const runtime = {
      workspaceId: 'primary',
      workspaceCwd: repo,
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
    } as unknown as WorkspaceRuntime;

    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitBranchRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([runtime]),
      sendBridgeError: (res, err) => {
        res.status(500).json({ error: String(err) });
      },
      mutate: () => (_req, _res, next) => next(),
    });

    const first = await request(app).get('/workspaces/primary/git/branches');
    expect(first.status).toBe(200);
    expect(first.body.local.map((b: { name: string }) => b.name)).toEqual([
      'main',
    ]);

    const created = await request(app)
      .post('/workspaces/primary/git/branch')
      .send({ name: 'feat/cached-invalidation' });
    expect(created.status).toBe(200);

    const after = await request(app).get('/workspaces/primary/git/branches');
    expect(after.status).toBe(200);
    expect(after.body.head).toBe('feat/cached-invalidation');
    expect(after.body.local.map((b: { name: string }) => b.name)).toEqual([
      'feat/cached-invalidation',
      'main',
    ]);
  });

  it('performs zero synchronous fs calls on getCachedGitBranches and invalidateGitBranchesCache (including linked worktrees)', async () => {
    const repo = makeRepo();
    const wtDir = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-git-wt-nosync-')),
      'linked',
    );
    tmpRoots.push(path.dirname(wtDir));
    git(repo, 'worktree', 'add', '-q', '-b', 'wt-nosync', wtDir);

    const openSyncSpy = vi.spyOn(fs, 'openSync');
    const fstatSyncSpy = vi.spyOn(fs, 'fstatSync');
    const readSyncSpy = vi.spyOn(fs, 'readSync');
    const closeSyncSpy = vi.spyOn(fs, 'closeSync');
    const statSyncSpy = vi.spyOn(fs, 'statSync');
    const lstatSyncSpy = vi.spyOn(fs, 'lstatSync');
    const existsSyncSpy = vi.spyOn(fs, 'existsSync');
    const realpathSyncSpy = vi.spyOn(fs, 'realpathSync');

    const fetcher = vi.fn(async () => fakeResult('wt-nosync', 1));
    await getCachedGitBranches(repo, undefined, fetcher);
    await getCachedGitBranches(wtDir, undefined, fetcher);
    await getCachedGitBranches(wtDir, undefined, fetcher);
    await invalidateGitBranchesCache(wtDir);
    await getCachedGitBranches(wtDir, undefined, fetcher);

    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(openSyncSpy).not.toHaveBeenCalled();
    expect(fstatSyncSpy).not.toHaveBeenCalled();
    expect(readSyncSpy).not.toHaveBeenCalled();
    expect(closeSyncSpy).not.toHaveBeenCalled();
    expect(statSyncSpy).not.toHaveBeenCalled();
    expect(lstatSyncSpy).not.toHaveBeenCalled();
    expect(existsSyncSpy).not.toHaveBeenCalled();
    expect(realpathSyncSpy).not.toHaveBeenCalled();
  });

  it('fails open on broken commondir symlink, oversized gitdir pointer, non-git dir, and tolerates close rejection after a successful read', async () => {
    // 1. Non-git directory fails open without caching.
    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-nongit-'));
    tmpRoots.push(nonGitDir);
    const nonGitFetcher = vi.fn(async () => fakeResult('main', 1));
    await getCachedGitBranches(nonGitDir, undefined, nonGitFetcher);
    await getCachedGitBranches(nonGitDir, undefined, nonGitFetcher);
    expect(nonGitFetcher).toHaveBeenCalledTimes(2);

    // 2. Broken commondir symlink inside a linked worktree gitdir fails closed
    // (does not pretend commonDir === gitDir and cache a truncated fingerprint).
    const brokenRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-broken-commondir-'),
    );
    tmpRoots.push(brokenRoot);
    const fakeGitDir = path.join(brokenRoot, 'fake-gitdir');
    fs.mkdirSync(fakeGitDir, { recursive: true });
    fs.writeFileSync(path.join(fakeGitDir, 'HEAD'), 'ref: refs/heads/main\n');
    fs.symlinkSync(
      path.join(brokenRoot, 'does-not-exist'),
      path.join(fakeGitDir, 'commondir'),
    );
    const wtRoot = path.join(brokenRoot, 'wt');
    fs.mkdirSync(wtRoot);
    fs.writeFileSync(path.join(wtRoot, '.git'), `gitdir: ${fakeGitDir}\n`);

    const brokenFetcher = vi.fn(async () => fakeResult('main', 2));
    await getCachedGitBranches(wtRoot, undefined, brokenFetcher);
    await getCachedGitBranches(wtRoot, undefined, brokenFetcher);
    expect(brokenFetcher).toHaveBeenCalledTimes(2);

    // 3. Oversized .git pointer (> 8 KiB) fails open without caching.
    const bigPtrRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-big-gitptr-'),
    );
    tmpRoots.push(bigPtrRoot);
    fs.writeFileSync(
      path.join(bigPtrRoot, '.git'),
      `gitdir: ${'a'.repeat(9_000)}\n`,
    );
    const bigPtrFetcher = vi.fn(async () => fakeResult('main', 3));
    await getCachedGitBranches(bigPtrRoot, undefined, bigPtrFetcher);
    await getCachedGitBranches(bigPtrRoot, undefined, bigPtrFetcher);
    expect(bigPtrFetcher).toHaveBeenCalledTimes(2);

    // 4. Close rejection after a successful HEAD read does not fail caching.
    const repo = makeRepo();
    const realOpen = fs.promises.open.bind(fs.promises);
    const headPath = path.join(fs.realpathSync(repo), '.git', 'HEAD');
    vi.spyOn(fs.promises, 'open').mockImplementation(async (p, flags, mode) => {
      const handle = await realOpen(p, flags, mode);
      if (String(p) === headPath) {
        const realClose = handle.close.bind(handle);
        handle.close = async () => {
          await realClose();
          throw new Error('simulated EIO on close');
        };
      }
      return handle;
    });
    const closeRejectFetcher = vi.fn(async () => fakeResult('main', 4));
    await getCachedGitBranches(repo, undefined, closeRejectFetcher);
    await getCachedGitBranches(repo, undefined, closeRejectFetcher);
    expect(closeRejectFetcher).toHaveBeenCalledTimes(1);
  });

  it.skipIf(process.platform === 'win32')(
    'rejects writer-fed FIFOs without hanging on commondir (fails open) and HEAD (degrades cleanly)',
    async () => {
      // 1. Writer-fed FIFO at linked worktree `commondir`: `O_RDONLY | O_NONBLOCK`
      // opens cleanly and the post-open `handle.stat().isFile()` check rejects it,
      // forcing `resolveGitDirsAsync` to return null (fail-open, uncached).
      const fifoRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-fifo-commondir-'),
      );
      tmpRoots.push(fifoRoot);
      const fakeGitDir = path.join(fifoRoot, 'fake-gitdir');
      fs.mkdirSync(fakeGitDir, { recursive: true });
      fs.writeFileSync(path.join(fakeGitDir, 'HEAD'), 'ref: refs/heads/main\n');
      const commonDirFifo = path.join(fakeGitDir, 'commondir');
      execFileSync('mkfifo', [commonDirFifo]);
      const wtRoot = path.join(fifoRoot, 'wt');
      fs.mkdirSync(wtRoot);
      fs.writeFileSync(path.join(wtRoot, '.git'), `gitdir: ${fakeGitDir}\n`);

      const commonWriterFd = fs.openSync(commonDirFifo, fs.constants.O_RDWR);
      try {
        const fifoFetcher = vi.fn(async () => fakeResult('main', 5));
        await getCachedGitBranches(wtRoot, undefined, fifoFetcher);
        await getCachedGitBranches(wtRoot, undefined, fifoFetcher);
        expect(fifoFetcher).toHaveBeenCalledTimes(2);
      } finally {
        fs.closeSync(commonWriterFd);
      }

      // 2. Writer-fed FIFO at `.git/HEAD`: does not block the event loop.
      const repo = makeRepo();
      const headPath = path.join(repo, '.git', 'HEAD');
      fs.unlinkSync(headPath);
      execFileSync('mkfifo', [headPath]);
      const headWriterFd = fs.openSync(headPath, fs.constants.O_RDWR);
      try {
        const headFetcher = vi.fn(async () => fakeResult('main', 6));
        const result = await getCachedGitBranches(repo, undefined, headFetcher);
        expect(result.head).toBe('main');
        expect(headFetcher).toHaveBeenCalledTimes(1);
      } finally {
        fs.closeSync(headWriterFd);
      }
    },
  );
});
