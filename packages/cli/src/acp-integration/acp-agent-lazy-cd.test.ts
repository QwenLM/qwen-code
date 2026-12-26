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
const isPathTrustedMock = vi.hoisted(() =>
  vi.fn<(candidate: string) => boolean>(),
);
vi.mock('@qwen-code/qwen-code-core/services/lazy-worktree.js', () => ({
  materializeLazyWorktree: materializeLazyWorktreeMock,
  hasDeferredLazyPath: hasDeferredLazyPathMock,
}));
vi.mock('@qwen-code/settings/config/trustedFolders.js', () => ({
  loadTrustedFolders: () => ({ isPathTrusted: isPathTrustedMock }),
}));

import {
  isTrustedLazyCdTarget,
  resolveAddedDirectoryTarget,
  statSessionCdTarget,
  statTrustedSessionCdTarget,
  untrustedDeferredLazyCdTarget,
} from './acp-agent-lazy-cd.js';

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

  it('accepts a symlinked allowed root for a deferred lazy target', async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-lazy-cd-rootlink-')),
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
      const worktreesLink = path.join(root, 'worktrees-link');
      await fs.symlink(
        path.join(workspace, '.qwen', 'worktrees'),
        worktreesLink,
      );
      hasDeferredLazyPathMock.mockReset().mockResolvedValue(true);
      materializeLazyWorktreeMock
        .mockReset()
        .mockImplementationOnce(async () => {
          await fs.mkdir(deferredDir, { recursive: true });
        });

      const stats = await statSessionCdTarget(
        deferredDir,
        lazyRoot,
        [worktreesLink],
        true,
      );

      expect(stats?.isDirectory()).toBe(true);
      expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(lazyRoot);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('prefers a nested lazy worktree root over the parent lazy root', async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-lazy-cd-nested-')),
    );
    try {
      const workspace = path.join(root, 'repo');
      const parentRoot = path.join(workspace, '.qwen', 'worktrees', 'parent');
      const nestedRepo = path.join(parentRoot, 'inner');
      const childRoot = path.join(nestedRepo, '.qwen', 'worktrees', 'child');
      const deferredDir = path.join(childRoot, 'src');
      await fs.mkdir(childRoot, { recursive: true });
      for (const [repoTop, slug] of [
        [workspace, 'parent'],
        [nestedRepo, 'child'],
      ] as const) {
        const marker = path.join(
          repoTop,
          '.git',
          'worktrees',
          slug,
          'qwen-lazy',
        );
        await fs.mkdir(path.dirname(marker), { recursive: true });
        await fs.writeFile(marker, 'base\n');
      }
      hasDeferredLazyPathMock
        .mockReset()
        .mockImplementation(async (lazyRoot: string) => lazyRoot === childRoot);
      materializeLazyWorktreeMock
        .mockReset()
        .mockImplementation(async (lazyRoot: string) => {
          if (lazyRoot !== childRoot) {
            throw new Error('wrong root: ' + lazyRoot);
          }
          await fs.mkdir(deferredDir, { recursive: true });
        });

      const stats = await statSessionCdTarget(
        deferredDir,
        parentRoot,
        [workspace],
        true,
      );

      expect(stats?.isDirectory()).toBe(true);
      expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(childRoot);
      expect(hasDeferredLazyPathMock).toHaveBeenCalledWith(
        childRoot,
        deferredDir,
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects a lexically trusted symlink alias into an untrusted checkout', async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-lazy-cd-trust-')),
    );
    try {
      const trusted = path.join(root, 'trusted');
      const untrusted = path.join(root, 'untrusted');
      const target = path.join(untrusted, 'src');
      await fs.mkdir(trusted, { recursive: true });
      await fs.mkdir(target, { recursive: true });
      const alias = path.join(trusted, 'alias');
      await fs.symlink(target, alias);
      const isTrusted = (candidate: string) =>
        candidate === trusted || candidate.startsWith(trusted + path.sep);

      expect(await isTrustedLazyCdTarget(alias, isTrusted)).toBe(false);
      expect(await isTrustedLazyCdTarget(target, isTrusted)).toBe(false);
      expect(await isTrustedLazyCdTarget(alias, () => true)).toBe(true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('reports an untrusted deferred lazy worktree target before materialization', async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-lazy-cd-untrusted-')),
    );
    try {
      const trusted = path.join(root, 'trusted');
      const workspace = path.join(root, 'repo');
      const lazyRoot = path.join(workspace, '.qwen', 'worktrees', 'lazy');
      const deferred = path.join(lazyRoot, 'src');
      await fs.mkdir(trusted, { recursive: true });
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
      const alias = path.join(trusted, 'alias');
      await fs.symlink(deferred, alias);
      const isTrusted = (candidate: string) =>
        candidate === trusted || candidate.startsWith(trusted + path.sep);

      expect(await untrustedDeferredLazyCdTarget(alias, isTrusted)).toBe(
        deferred,
      );
      expect(
        await untrustedDeferredLazyCdTarget(deferred, () => true),
      ).toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('gates materialization on folder trust for trusted session cd', async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-lazy-cd-trusted-')),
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
      hasDeferredLazyPathMock.mockReset().mockResolvedValue(true);
      materializeLazyWorktreeMock.mockReset().mockImplementation(async () => {
        await fs.mkdir(deferredDir, { recursive: true });
      });
      isPathTrustedMock.mockReset().mockReturnValue(false);

      expect(
        await statTrustedSessionCdTarget(
          deferredDir,
          lazyRoot,
          undefined,
          true,
          true,
        ),
      ).toBeUndefined();
      expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();

      isPathTrustedMock.mockReturnValue(true);
      const stats = await statTrustedSessionCdTarget(
        deferredDir,
        lazyRoot,
        undefined,
        true,
        true,
      );
      expect(stats?.isDirectory()).toBe(true);
      expect(materializeLazyWorktreeMock).toHaveBeenCalledWith(lazyRoot);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('propagates materialization conflicts from added directory targets', async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-lazy-cd-add-')),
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
      hasDeferredLazyPathMock.mockReset().mockResolvedValue(true);
      materializeLazyWorktreeMock
        .mockReset()
        .mockRejectedValue(
          new Error('Lazy checkout conflicts with existing worktree files'),
        );
      isPathTrustedMock.mockReset().mockReturnValue(true);

      await expect(
        resolveAddedDirectoryTarget(deferredDir, lazyRoot, true),
      ).rejects.toThrow('Lazy checkout conflicts');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('propagates materialization conflicts instead of reporting not found', async () => {
    const root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-lazy-cd-conflict-')),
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
      hasDeferredLazyPathMock.mockReset().mockResolvedValue(true);
      materializeLazyWorktreeMock
        .mockReset()
        .mockRejectedValue(
          new Error('Lazy checkout conflicts with existing worktree files'),
        );

      await expect(
        statSessionCdTarget(deferredDir, lazyRoot, [workspace], true),
      ).rejects.toThrow('Lazy checkout conflicts');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
