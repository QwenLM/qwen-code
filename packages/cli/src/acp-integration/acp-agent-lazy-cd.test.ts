/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SESSION_INITIAL_CWD_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';
import type { LoadedSettings } from '@qwen-code/settings/config/settings.js';
import { resolveInitialSessionWorkingDir } from './initial-cwd.js';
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
const roots: string[] = [];
async function fixture(prefix: string) {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), `qwen-lazy-cd-${prefix}-`)),
  );
  roots.push(root);
  const workspace = path.join(root, 'repo');
  const lazyRoot = path.join(workspace, '.qwen', 'worktrees', 'lazy');
  return {
    root,
    workspace,
    lazyRoot,
    deferredDir: path.join(lazyRoot, 'src'),
  };
}
async function lazyMarker(repoTop: string, slug: string) {
  const marker = path.join(repoTop, '.git', 'worktrees', slug, 'qwen-lazy');
  await fs.mkdir(path.dirname(marker), { recursive: true });
  await fs.writeFile(marker, 'base\n');
}
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await fs.rm(root, { recursive: true, force: true });
  }
});
describe('lazy cd symlink aliases', () => {
  it.each(['cd', 'initialCwd'])(
    'rechecks the directory when another request finishes checkout during %s',
    async (operation) => {
      const { workspace, lazyRoot, deferredDir } = await fixture('race');
      await fs.mkdir(lazyRoot, { recursive: true });
      await lazyMarker(workspace, 'lazy');
      materializeLazyWorktreeMock.mockReset();
      hasDeferredLazyPathMock.mockReset().mockImplementationOnce(async () => {
        await fs.mkdir(deferredDir);
        return false;
      });
      if (operation === 'cd') {
        const stats = await statSessionCdTarget(
          deferredDir,
          lazyRoot,
          [workspace],
          true,
        );
        expect(stats?.isDirectory()).toBe(true);
      } else {
        await expect(
          resolveInitialSessionWorkingDir({
            meta: {
              [SESSION_INITIAL_CWD_META_KEY]: {
                path: deferredDir,
                allowedRoots: [workspace],
              },
            },
            workspaceCwd: workspace,
            settings: { merged: {} } as LoadedSettings,
            trustedManagedParent: true,
            provisionalStandalone: false,
            agentHostReadOnly: false,
          }),
        ).resolves.toBe(deferredDir);
      }
      expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();
    },
  );
  it('materializes a deferred directory reached through a symlink alias', async () => {
    const { workspace, lazyRoot, deferredDir } = await fixture('alias');
    await fs.mkdir(lazyRoot, { recursive: true });
    await lazyMarker(workspace, 'lazy');
    const alias = path.join(workspace, 'alias-src');
    await fs.symlink(path.join('.qwen', 'worktrees', 'lazy', 'src'), alias);
    hasDeferredLazyPathMock.mockReset().mockResolvedValue(true);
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
    expect(hasDeferredLazyPathMock).toHaveBeenCalledWith(lazyRoot, deferredDir);
  });
  it('accepts a symlinked allowed root for a deferred lazy target', async () => {
    const { root, workspace, lazyRoot, deferredDir } =
      await fixture('rootlink');
    await fs.mkdir(lazyRoot, { recursive: true });
    await lazyMarker(workspace, 'lazy');
    const worktreesLink = path.join(root, 'worktrees-link');
    await fs.symlink(path.join(workspace, '.qwen', 'worktrees'), worktreesLink);
    hasDeferredLazyPathMock.mockReset().mockResolvedValue(true);
    materializeLazyWorktreeMock.mockReset().mockImplementationOnce(async () => {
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
  });
  it('prefers a nested lazy worktree root over the parent lazy root', async () => {
    const { workspace, lazyRoot: parentRoot } = await fixture('nested');
    const nestedRepo = path.join(parentRoot, 'inner');
    const childRoot = path.join(nestedRepo, '.qwen', 'worktrees', 'child');
    const deferredDir = path.join(childRoot, 'src');
    await fs.mkdir(childRoot, { recursive: true });
    await lazyMarker(workspace, 'parent');
    await lazyMarker(nestedRepo, 'child');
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
  });
  it('rejects a lexically trusted symlink alias into an untrusted checkout', async () => {
    const { root } = await fixture('trust');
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
  });
  it('reports an untrusted deferred lazy worktree target before materialization', async () => {
    const { root, workspace, lazyRoot, deferredDir } =
      await fixture('untrusted');
    const trusted = path.join(root, 'trusted');
    await fs.mkdir(trusted, { recursive: true });
    await fs.mkdir(lazyRoot, { recursive: true });
    await lazyMarker(workspace, 'lazy');
    const alias = path.join(trusted, 'alias');
    await fs.symlink(deferredDir, alias);
    const isTrusted = (candidate: string) =>
      candidate === trusted || candidate.startsWith(trusted + path.sep);
    expect(await untrustedDeferredLazyCdTarget(alias, isTrusted)).toBe(
      deferredDir,
    );
    expect(
      await untrustedDeferredLazyCdTarget(deferredDir, () => true),
    ).toBeUndefined();
  });
  it('gates materialization on folder trust for trusted session cd', async () => {
    const { workspace, lazyRoot, deferredDir } = await fixture('trusted');
    await fs.mkdir(lazyRoot, { recursive: true });
    await lazyMarker(workspace, 'lazy');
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
  });
  it('skips materialization for undeferred paths and disallowed roots', async () => {
    const { workspace, lazyRoot, deferredDir } = await fixture('gates');
    await fs.mkdir(lazyRoot, { recursive: true });
    await lazyMarker(workspace, 'lazy');
    hasDeferredLazyPathMock.mockReset().mockResolvedValueOnce(false);
    materializeLazyWorktreeMock.mockReset();
    await expect(
      statSessionCdTarget(deferredDir, lazyRoot, [workspace], true),
    ).resolves.toBeUndefined();
    expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();
    hasDeferredLazyPathMock.mockResolvedValue(true);
    await expect(
      statSessionCdTarget(
        deferredDir,
        lazyRoot,
        [path.join(workspace, 'other')],
        true,
      ),
    ).resolves.toBeUndefined();
    expect(materializeLazyWorktreeMock).not.toHaveBeenCalled();
  });
  it('propagates materialization conflicts from added directory targets', async () => {
    const { workspace, lazyRoot, deferredDir } = await fixture('add');
    await fs.mkdir(lazyRoot, { recursive: true });
    await lazyMarker(workspace, 'lazy');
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
  });
  it('propagates materialization conflicts instead of reporting not found', async () => {
    const { workspace, lazyRoot, deferredDir } = await fixture('conflict');
    await fs.mkdir(lazyRoot, { recursive: true });
    await lazyMarker(workspace, 'lazy');
    hasDeferredLazyPathMock.mockReset().mockResolvedValue(true);
    materializeLazyWorktreeMock
      .mockReset()
      .mockRejectedValue(
        new Error('Lazy checkout conflicts with existing worktree files'),
      );
    await expect(
      statSessionCdTarget(deferredDir, lazyRoot, [workspace], true),
    ).rejects.toThrow('Lazy checkout conflicts');
  });
});
