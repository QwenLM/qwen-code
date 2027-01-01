/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Per-entry failures must not certify the sweep. The root-level gates (invalid
// root, unsafe containment, unreadable worktrees directory) are covered in
// worktreeCleanup.test.ts; these are the two failures that happen *after* the
// directory was enumerated successfully, where a zero count used to be
// byte-identical to "nothing was stale".
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';
import { isSlowTestHost } from '../test-utils/slow-test-host.js';
import { GitWorktreeService } from './gitWorktreeService.js';
import { cleanupStaleAgentWorktreesWithStats } from './worktreeCleanup.js';

// The real `node:fs/promises` namespace is frozen, so `vi.spyOn` on it throws
// `Cannot redefine property`. The automock keeps every implementation and only
// makes the exports replaceable for the injected case below.
vi.mock('node:fs/promises', { spy: true });

const AGED = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);

describe('cleanupStaleAgentWorktreesWithStats per-entry failures', () => {
  const timeoutMs = isSlowTestHost() ? 60_000 : 30_000;
  vi.setConfig({ testTimeout: timeoutMs, hookTimeout: timeoutMs });

  let parent: string;
  let repoRoot: string;
  let worktreesDir: string;
  let worktreePath: string;

  beforeEach(async () => {
    parent = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-wt-entry-')),
    );
    repoRoot = path.join(parent, 'repo');
    await fs.mkdir(repoRoot);
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: repoRoot, stdio: 'ignore' });
    git('init', '-q');
    git('symbolic-ref', 'HEAD', 'refs/heads/main');
    git('config', 'user.email', 't@e.com');
    git('config', 'user.name', 't');
    git('config', 'commit.gpgsign', 'false');
    await fs.writeFile(path.join(repoRoot, '.gitignore'), 'node_modules/\n');
    git('add', '.');
    git('commit', '-qm', 'init', '--no-verify');
    const service = new GitWorktreeService(repoRoot);
    const created = await service.createUserWorktree('agent-aabbccd', 'main');
    expect(created.success).toBe(true);
    worktreePath = created.worktree!.path;
    await fs.utimes(worktreePath, AGED, AGED);
    worktreesDir = path.join(repoRoot, '.qwen', 'worktrees');
  });

  afterEach(async () => {
    await fs.chmod(worktreesDir, 0o700).catch(() => {});
    await fs.rm(parent, { recursive: true, force: true });
  });

  it('reaps the same fixture when nothing is impaired', async () => {
    // Negative control for the case below: the fixture itself must be reapable,
    // so a zero there is the failure path's doing and not a stale-cutoff or
    // dirty-checkout skip.
    const res = await cleanupStaleAgentWorktreesWithStats(repoRoot);
    expect(res.removed).toBe(1);
    expect(res.completed).toBeUndefined();
    await expect(fs.stat(worktreePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'marks a failed removal incomplete instead of certifying a zero sweep',
    async () => {
      // Readable and searchable, so enumeration and stat succeed, but the
      // directory entry cannot be unlinked: `git worktree remove` fails.
      await fs.chmod(worktreesDir, 0o500);
      let res;
      try {
        res = await cleanupStaleAgentWorktreesWithStats(repoRoot);
      } finally {
        await fs.chmod(worktreesDir, 0o700);
      }
      expect(res.removed).toBe(0);
      expect(res.completed).toBe(false);
      await expect(fs.stat(worktreePath)).resolves.toBeDefined();
    },
  );

  it.skipIf(!arePermissionBitsEnforced())(
    'does not certify a re-aged leftover from a failed removal',
    async () => {
      // The failed removal above unlinked `.git` and the contents before the
      // parent refused to drop the directory, and refreshed its mtime. Once
      // stale again, `worktreeHasWork` fails closed on the missing link, so
      // the next sweep must still report incomplete instead of a clean zero.
      await fs.chmod(worktreesDir, 0o500);
      try {
        const first = await cleanupStaleAgentWorktreesWithStats(repoRoot);
        expect(first.removed).toBe(0);
        expect(first.completed).toBe(false);
      } finally {
        await fs.chmod(worktreesDir, 0o700);
      }
      await expect(
        fs.stat(path.join(worktreePath, '.git')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      await fs.utimes(worktreePath, AGED, AGED);
      const retry = await cleanupStaleAgentWorktreesWithStats(repoRoot);
      expect(retry.removed).toBe(0);
      expect(retry.completed).toBe(false);
      await expect(fs.stat(worktreePath)).resolves.toBeDefined();
    },
  );

  it('marks a non-ENOENT per-entry stat failure incomplete', async () => {
    // A permission-denied parent is refused by the containment check before
    // the loop, so the reachable shape is an I/O error on an entry whose
    // directory enumerated fine. Inject it on the exact worktree path.
    const originalStat = fs.stat;
    const spy = vi.spyOn(fs, 'stat').mockImplementation(((
      target: Parameters<typeof fs.stat>[0],
      ...rest: unknown[]
    ) => {
      if (String(target) === worktreePath) {
        return Promise.reject(
          Object.assign(new Error('injected EIO'), { code: 'EIO' }),
        );
      }
      return (originalStat as (...a: unknown[]) => Promise<unknown>)(
        target,
        ...rest,
      );
    }) as typeof fs.stat);
    try {
      const res = await cleanupStaleAgentWorktreesWithStats(repoRoot);
      expect(res.removed).toBe(0);
      expect(res.completed).toBe(false);
    } finally {
      spy.mockRestore();
    }
    await expect(fs.stat(worktreePath)).resolves.toBeDefined();
  });
});
