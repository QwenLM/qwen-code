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

  beforeEach(() => {
    repoRoot = mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-index-lock-'));
    const run = (args: string[]) =>
      execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe' });
    run(['init', '-b', 'main']);
    run(['config', 'user.email', 'test@example.com']);
    run(['config', 'user.name', 'Test User']);
    writeFileSync(path.join(repoRoot, 'tracked.txt'), 'base\n');
    run(['add', '.']);
    run(['commit', '-m', 'init']);
  });

  afterEach(() => {
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it('returns typed worktree_git_locked (stale: true) on an aged 0-byte index.lock and recovers after lock removal', async () => {
    await fs.writeFile(path.join(repoRoot, 'tracked.txt'), 'dirty edit\n');
    const lockPath = path.join(repoRoot, '.git', 'index.lock');
    await fs.writeFile(lockPath, '');
    const staleEpochSec = (Date.now() - 20 * 60 * 1000) / 1000;
    await fs.utimes(lockPath, staleEpochSec, staleEpochSec);

    const service = new GitWorktreeService(repoRoot);
    const blocked = await service.createUserWorktree('stale-lock-wt', 'main', {
      detached: true,
      carryDirtyState: true,
    });
    expect(blocked.success).toBe(false);
    expect(blocked.code).toBe('worktree_git_locked');
    expect(blocked.gitLock).toMatchObject({
      stale: true,
      lockPath: '.git/index.lock',
    });
    expect(blocked.gitLock?.ageMs).toBeGreaterThanOrEqual(5 * 60 * 1000);
    expect(blocked.error).toContain('.git/index.lock');
    expect(blocked.error).toContain('remove the lock file');
    expect(blocked.error).not.toContain(repoRoot);
    await expect(
      fs.lstat(service.getUserWorktreePath('stale-lock-wt')),
    ).rejects.toThrow();

    await fs.rm(lockPath, { force: true });
    const recovered = await service.createUserWorktree(
      'stale-lock-wt',
      'main',
      { detached: true, carryDirtyState: true },
    );
    expect(recovered.success).toBe(true);
    expect(
      await fs.readFile(
        path.join(recovered.worktree!.path, 'tracked.txt'),
        'utf8',
      ),
    ).toBe('dirty edit\n');
  });

  it('returns typed worktree_git_locked (stale: false) on a fresh or open-FD-held index.lock', async () => {
    await fs.writeFile(path.join(repoRoot, 'tracked.txt'), 'live edit\n');
    const lockPath = path.join(repoRoot, '.git', 'index.lock');
    const handle = await fs.open(lockPath, 'wx');
    try {
      const service = new GitWorktreeService(repoRoot);
      const freshBlocked = await service.createUserWorktree(
        'live-lock-wt',
        'main',
        { detached: true, carryDirtyState: true },
      );
      expect(freshBlocked.success).toBe(false);
      expect(freshBlocked.code).toBe('worktree_git_locked');
      expect(freshBlocked.gitLock).toMatchObject({
        stale: false,
        lockPath: '.git/index.lock',
      });
      expect(freshBlocked.error).toContain('Wait for it to finish');
      expect(freshBlocked.error).not.toContain(repoRoot);

      if (process.platform !== 'win32') {
        const oldSec = (Date.now() - 20 * 60 * 1000) / 1000;
        await fs.utimes(lockPath, oldSec, oldSec);
        const heldBlocked = await service.createUserWorktree(
          'held-lock-wt',
          'main',
          { detached: true, carryDirtyState: true },
        );
        expect(heldBlocked.success).toBe(false);
        expect(heldBlocked.code).toBe('worktree_git_locked');
        expect(heldBlocked.gitLock?.stale).toBe(false);
      }
    } finally {
      await handle.close();
      await fs.rm(lockPath, { force: true });
    }
  });

  it('captures dirty state concurrently across parallel createUserWorktree calls without index.lock contention', async () => {
    await fs.writeFile(path.join(repoRoot, 'tracked.txt'), 'concurrent edit\n');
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
    await expect(
      fs.lstat(path.join(repoRoot, '.git', 'index.lock')),
    ).rejects.toThrow();
  });
});
