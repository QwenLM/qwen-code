/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import type { Stats } from 'node:fs';
import * as path from 'node:path';
import { RequestError } from '@agentclientprotocol/sdk';
import { isSubpath } from '@qwen-code/qwen-code-core/utils/paths.js';
import {
  canonicalizeLazyWorktreePath,
  findLazyWorktreeRoot,
  isLazyWorktree,
} from '@qwen-code/qwen-code-core/services/lazy-worktree-paths.js';
import { loadTrustedFolders } from '@qwen-code/settings/config/trustedFolders.js';

async function canonicalizeAllowedRoot(root: string): Promise<string> {
  const resolved = path.resolve(root);
  return (await canonicalizeLazyWorktreePath(resolved)) ?? resolved;
}

export async function materializeLazyCdTarget(
  currentDir: string,
  targetPath: string,
  allowedRoots?: unknown,
): Promise<boolean> {
  const resolvedTarget = path.resolve(targetPath);
  const canonicalTarget =
    (await canonicalizeLazyWorktreePath(resolvedTarget)) ?? resolvedTarget;
  if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
    const roots = allowedRoots.filter(
      (root): root is string => typeof root === 'string',
    );
    if (roots.length === 0) return false;
    const canonicalRoots = await Promise.all(
      roots.map(canonicalizeAllowedRoot),
    );
    if (!canonicalRoots.some((root) => isSubpath(root, canonicalTarget))) {
      return false;
    }
  }
  let lazyRoot = findLazyWorktreeRoot(canonicalTarget);
  if (!lazyRoot || !isSubpath(lazyRoot, canonicalTarget))
    lazyRoot = findLazyWorktreeRoot(currentDir);
  if (!lazyRoot || !isSubpath(lazyRoot, canonicalTarget)) return false;
  if (!(await isLazyWorktree(lazyRoot))) return false;
  const { hasDeferredLazyPath, materializeLazyWorktree } = await import(
    '@qwen-code/qwen-code-core/services/lazy-worktree.js'
  );
  if (!(await hasDeferredLazyPath(lazyRoot, canonicalTarget))) return false;
  await materializeLazyWorktree(lazyRoot);
  return true;
}

async function canonicalLazyCdTarget(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  return (await canonicalizeLazyWorktreePath(resolved)) ?? resolved;
}

export async function isTrustedLazyCdTarget(
  targetPath: string,
  isTrusted: (candidate: string) => boolean,
): Promise<boolean> {
  const resolved = path.resolve(targetPath);
  if (!isTrusted(resolved)) return false;
  const canonical = await canonicalLazyCdTarget(resolved);
  return canonical === resolved || isTrusted(canonical);
}

export async function untrustedDeferredLazyCdTarget(
  targetPath: string,
  isTrusted: (candidate: string) => boolean,
): Promise<string | undefined> {
  if (await isTrustedLazyCdTarget(targetPath, isTrusted)) return undefined;
  const canonical = await canonicalLazyCdTarget(targetPath);
  return (await isLazyWorktree(canonical)) ? canonical : undefined;
}

export async function statTrustedSessionCdTarget(
  targetPath: string,
  currentDir: string,
  allowedRoots: unknown,
  allowMaterialize: boolean,
  folderTrustEnabled: boolean,
): Promise<Stats | undefined> {
  const canMaterialize =
    allowMaterialize &&
    (!folderTrustEnabled ||
      (await isTrustedLazyCdTarget(
        targetPath,
        (candidate) => loadTrustedFolders().isPathTrusted(candidate) === true,
      )));
  return statSessionCdTarget(
    targetPath,
    currentDir,
    allowedRoots,
    canMaterialize,
  );
}

export async function resolveAddedDirectoryTarget(
  targetPath: string,
  currentDir: string,
  folderTrustEnabled: boolean,
): Promise<string> {
  const stats = await statTrustedSessionCdTarget(
    targetPath,
    currentDir,
    undefined,
    true,
    folderTrustEnabled,
  );
  if (!stats?.isDirectory()) {
    throw new RequestError(-32002, `Directory not found: ${targetPath}`, {
      errorKind: 'directory_not_found',
      path: targetPath,
    });
  }
  try {
    return await fs.realpath(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new RequestError(-32002, `Directory not found: ${targetPath}`, {
        errorKind: 'directory_not_found',
        path: targetPath,
      });
    }
    throw error;
  }
}

export async function statSessionCdTarget(
  targetPath: string,
  currentDir: string,
  allowedRoots: unknown,
  allowMaterialize: boolean,
): Promise<Stats | undefined> {
  try {
    return await fs.stat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !allowMaterialize)
      return undefined;
    if (
      !(await materializeLazyCdTarget(currentDir, targetPath, allowedRoots))
    ) {
      return undefined;
    }
    return await fs
      .stat(targetPath)
      .catch((statError: NodeJS.ErrnoException) => {
        if (statError?.code === 'ENOENT') return undefined;
        throw statError;
      });
  }
}
