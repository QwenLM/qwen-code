/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearRecentGitStatusCache,
  ClientGitStatusState,
  getRecentGitStatusAsync,
  NO_EXEC_CONFIG_ARGS,
} from './git-status-cache.js';
import { getRecentGitStatus, NO_EXEC_CONFIG } from './gitUtils.js';

function initTempGitRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'Test User'], {
    cwd: dir,
    stdio: 'ignore',
  });
  fs.writeFileSync(path.join(dir, 'README.md'), 'initial\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '--no-verify', '-m', 'initial commit'], {
    cwd: dir,
    stdio: 'ignore',
  });
  return dir;
}

describe('git-status-cache hardening parity', () => {
  it('carries exactly the program-valued config guards gitUtils applies', () => {
    expect([...NO_EXEC_CONFIG_ARGS]).toEqual([...NO_EXEC_CONFIG]);
  });
});

describe('git-status-cache', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    clearRecentGitStatusCache();
  });

  afterEach(() => {
    clearRecentGitStatusCache();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('matches getRecentGitStatus output format on a real git repository', async () => {
    const repo = initTempGitRepo('git-status-cache-match-');
    tempDirs.push(repo);

    const syncSnapshot = getRecentGitStatus(repo);
    const asyncSnapshot = await getRecentGitStatusAsync(repo);

    expect(asyncSnapshot).not.toBeNull();
    expect(asyncSnapshot).toBe(syncSnapshot);
    expect(asyncSnapshot).toContain('Current branch: main');
    expect(asyncSnapshot).toContain('initial commit');
  });

  it('returns null for a non-git directory', async () => {
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'git-status-nogit-'));
    tempDirs.push(nonGit);

    expect(await getRecentGitStatusAsync(nonGit)).toBeNull();
  });

  it('reuses cached snapshot within TTL and refreshes on bypassCache or TTL expiry', async () => {
    const repo = initTempGitRepo('git-status-cache-ttl-');
    tempDirs.push(repo);

    const first = await getRecentGitStatusAsync(repo, { ttlMs: 30_000 });
    expect(first).toContain('(clean)');

    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'untracked\n', 'utf8');

    // Within TTL, cached snapshot is returned without re-running git.
    const cached = await getRecentGitStatusAsync(repo, { ttlMs: 30_000 });
    expect(cached).toBe(first);

    // bypassCache forces a fresh async probe.
    const bypassed = await getRecentGitStatusAsync(repo, {
      bypassCache: true,
      ttlMs: 30_000,
    });
    expect(bypassed).toContain('?? dirty.txt');

    // Zero TTL expires immediately and re-probes on next call.
    fs.unlinkSync(path.join(repo, 'dirty.txt'));
    const uncached = await getRecentGitStatusAsync(repo, { ttlMs: 0 });
    expect(uncached).toBe(bypassed);
    const afterExpiry = await getRecentGitStatusAsync(repo, {
      bypassCache: true,
      ttlMs: 1,
    });
    expect(afterExpiry).toContain('(clean)');
  });

  it('isolates cached snapshots across distinct repositories / worktrees', async () => {
    const repoA = initTempGitRepo('git-status-cache-a-');
    const repoB = initTempGitRepo('git-status-cache-b-');
    tempDirs.push(repoA, repoB);
    fs.writeFileSync(path.join(repoB, 'only-in-b.txt'), 'b\n', 'utf8');

    const [snapA, snapB] = await Promise.all([
      getRecentGitStatusAsync(repoA, { ttlMs: 30_000 }),
      getRecentGitStatusAsync(repoB, { ttlMs: 30_000 }),
    ]);

    expect(snapA).toContain('(clean)');
    expect(snapA).not.toContain('only-in-b.txt');
    expect(snapB).toContain('only-in-b.txt');
  });

  it('coalesces concurrent probes for the same cwd via single-flight', async () => {
    const repo = initTempGitRepo('git-status-cache-sf-');
    tempDirs.push(repo);

    const results = await Promise.all([
      getRecentGitStatusAsync(repo, { ttlMs: 30_000 }),
      getRecentGitStatusAsync(repo, { ttlMs: 30_000 }),
      getRecentGitStatusAsync(repo, { ttlMs: 30_000 }),
    ]);

    expect(results[0]).not.toBeNull();
    expect(results[1]).toBe(results[0]);
    expect(results[2]).toBe(results[0]);
  });

  it('ClientGitStatusState does not let a pre-invalidate probe overwrite the fresh result', async () => {
    let resolveOld!: (value: string | null) => void;
    let resolveFresh!: (value: string | null) => void;
    const oldProbe = new Promise<string | null>((resolve) => {
      resolveOld = resolve;
    });
    const freshProbe = new Promise<string | null>((resolve) => {
      resolveFresh = resolve;
    });
    const probe = vi
      .fn()
      .mockImplementationOnce(() => oldProbe)
      .mockImplementationOnce(() => freshProbe);
    const state = new ClientGitStatusState(probe);
    const cfg = { getCwd: () => '/repo' };

    const staleCall = state.getAsync(cfg);
    state.invalidate();
    const freshCall = state.getAsync(cfg);

    resolveFresh('fresh-snapshot');
    await expect(freshCall).resolves.toBe('fresh-snapshot');
    resolveOld('stale-snapshot');
    await expect(staleCall).resolves.toBe('stale-snapshot');

    // The newer generation stays published even though the older probe
    // resolved last; the next call must not re-probe or serve the old tree.
    await expect(state.getAsync(cfg)).resolves.toBe('fresh-snapshot');
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('ClientGitStatusState respects execution environment and sandbox guards and invalidates cleanly', async () => {
    const repo = initTempGitRepo('git-status-cache-state-');
    tempDirs.push(repo);

    const sandboxedState = new ClientGitStatusState();
    expect(
      await sandboxedState.getAsync({
        getCwd: () => repo,
        getShellExecutionSandbox: () => ({ workspace: repo }),
      }),
    ).toBeNull();
    expect(
      await sandboxedState.getAsync({
        getCwd: () => repo,
        getExecutionEnvironment: () => ({ id: 'ssh' }),
      }),
    ).toBeNull();

    // The synchronous reader must honour the same host-execution guards: a
    // sandboxed or remote workspace may not run git on the host at all.
    const syncFetch = vi.fn().mockReturnValue('should-not-run');
    expect(
      sandboxedState.getSync(
        {
          getCwd: () => repo,
          getShellExecutionSandbox: () => ({ workspace: repo }),
        },
        syncFetch,
      ),
    ).toBeNull();
    expect(
      sandboxedState.getSync(
        {
          getCwd: () => repo,
          getExecutionEnvironment: () => ({ id: 'ssh' }),
        },
        syncFetch,
      ),
    ).toBeNull();
    expect(syncFetch).not.toHaveBeenCalled();

    const state = new ClientGitStatusState();
    const cfg = { getCwd: () => repo };
    const initial = await state.getAsync(cfg);
    expect(initial).toContain('(clean)');

    fs.writeFileSync(path.join(repo, 'changed.txt'), 'x\n', 'utf8');
    // Cached inside ClientGitStatusState until invalidated.
    expect(await state.getAsync(cfg)).toBe(initial);

    const syncSpy = vi.fn().mockReturnValue('sync-val');
    expect(state.getSync(cfg, syncSpy)).toBe(initial);
    expect(syncSpy).not.toHaveBeenCalled();

    state.invalidate();
    const refreshed = await state.getAsync(cfg);
    expect(refreshed).toContain('?? changed.txt');
  });
});
