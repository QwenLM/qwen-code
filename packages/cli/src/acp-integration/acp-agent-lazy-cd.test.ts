/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const materializeLazyWorktreeMock = vi.hoisted(() => vi.fn());
const hasDeferredLazyPathMock = vi.hoisted(() =>
  vi.fn().mockResolvedValue(true),
);
vi.mock('@qwen-code/qwen-code-core/services/lazy-worktree.js', () => ({
  materializeLazyWorktree: materializeLazyWorktreeMock,
  hasDeferredLazyPath: hasDeferredLazyPathMock,
}));

import { statSessionCdTarget } from './acp-agent-lazy-cd.js';

describe('lazy cd symlink aliases', () => {
  it('materializes a deferred directory reached through a symlink alias', async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-lazy-cd-')),
    );
    try {
      const workspace = path.join(root, 'repo');
      const lazyRoot = path.join(workspace, '.qwen', 'worktrees', 'lazy');
      const deferredDir = path.join(lazyRoot, 'src');
      await fs.mkdir(lazyRoot, { recursive: true });
      const marker = path.join(
        workspace,
        '.git',
        'worktrees',
        'lazy',
        'qwen-lazy',
      );
      await fs.mkdir(path.dirname(marker), { recursive: true });
      await fs.writeFile(marker, 'base\n');
      const alias = path.join(workspace, 'alias-src');
      await fs.symlink(path.join('.qwen', 'worktrees', 'lazy', 'src'), alias);
      materializeLazyWorktreeMock.mockImplementationOnce(async () => {
        await fs.mkdir(deferredDir, { recursive: true });
        await fs.writeFile(path.join(deferredDir, 'a'), 'x');
      });

      const stats = await statSessionCdTarget(
        alias,
        workspace,
        [workspace],
        true,
      );

      expect(stats?.isDirectory()).toBe(true);
      expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(lazyRoot);
      expect(hasDeferredLazyPathMock).toHaveBeenCalledWith(
        lazyRoot,
        deferredDir,
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
