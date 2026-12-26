/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ failInitialize: true }));
vi.mock('./lazy-worktree.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lazy-worktree.js')>();
  return {
    ...actual,
    initializeLazyCheckout: vi.fn(
      async (...args: Parameters<typeof actual.initializeLazyCheckout>) => {
        if (mocks.failInitialize) {
          mocks.failInitialize = false;
          throw new Error('simulated ENOSPC');
        }
        await actual.initializeLazyCheckout(...args);
      },
    ),
  };
});

import { GitWorktreeService } from './gitWorktreeService.js';
import { isLazyWorktree } from './lazy-worktree.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

describe.runIf(process.platform === 'linux')(
  'lazy worktree creation cleanup',
  () => {
    it('removes a registered worktree when lazy initialization throws', async () => {
      const root = await fs.realpath(
        await fs.mkdtemp(path.join(tmpdir(), 'qwen-lazy-create-')),
      );
      try {
        git(root, 'init', '-q', '-b', 'main');
        git(root, 'config', 'core.hooksPath', path.join(root, '.git/hooks'));
        git(root, 'config', 'user.name', 'Test');
        git(root, 'config', 'user.email', 'test@example.invalid');
        await fs.mkdir(path.join(root, 'src'));
        await fs.writeFile(path.join(root, 'src/deferred.txt'), 'later');
        git(root, 'add', '.');
        git(root, 'commit', '-qm', 'initial');
        const base = git(root, 'rev-parse', 'HEAD');
        const service = new GitWorktreeService(root);
        const first = await service.createUserWorktree('retry', base, {
          detached: true,
          lazy: true,
        });
        expect(first.success).toBe(false);
        expect(first.error).toContain('simulated ENOSPC');
        const worktreePath = path.join(root, '.qwen', 'worktrees', 'retry');
        await expect(fs.access(worktreePath)).rejects.toMatchObject({
          code: 'ENOENT',
        });
        expect(
          await fs
            .readdir(path.join(root, '.git', 'worktrees'))
            .catch(() => []),
        ).not.toContain('retry');

        const retry = await service.createUserWorktree('retry', base, {
          detached: true,
          lazy: true,
        });
        expect(retry.success).toBe(true);
        expect(retry.checkoutDecision).toBe('deferred:eligible');
        expect(await isLazyWorktree(retry.worktree!.path)).toBe(true);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });
  },
);
