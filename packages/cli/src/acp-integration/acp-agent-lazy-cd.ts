/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import type { Stats } from 'node:fs';
import * as path from 'node:path';
import { isSubpath } from '@qwen-code/qwen-code-core/utils/paths.js';
import {
  canonicalizeLazyWorktreePath,
  findLazyWorktreeRoot,
  isLazyWorktree,
} from '@qwen-code/qwen-code-core/services/lazy-worktree-paths.js';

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
    const resolvedRoots = roots.map((root) => path.resolve(root));
    if (
      !resolvedRoots.some((root) => isSubpath(root, resolvedTarget)) ||
      !resolvedRoots.some((root) => isSubpath(root, canonicalTarget))
    ) {
      return false;
    }
    const canonicalRoots = await Promise.all(
      roots.map(canonicalizeAllowedRoot),
    );
    if (
      !canonicalRoots.some((root) => isSubpath(root, canonicalTarget)) ||
      !canonicalRoots.some((root) => isSubpath(root, resolvedTarget))
    ) {
      return false;
    }
  }
  let lazyRoot = findLazyWorktreeRoot(currentDir);
  if (!lazyRoot || !isSubpath(lazyRoot, canonicalTarget))
    lazyRoot = findLazyWorktreeRoot(canonicalTarget);
  if (!lazyRoot || !isSubpath(lazyRoot, canonicalTarget)) return false;
  if (!(await isLazyWorktree(lazyRoot))) return false;
  const { hasDeferredLazyPath, materializeLazyWorktree } = await import(
    '@qwen-code/qwen-code-core/services/lazy-worktree.js'
  );
  if (!(await hasDeferredLazyPath(lazyRoot, canonicalTarget))) return false;
  await materializeLazyWorktree(lazyRoot);
  return true;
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
    try {
      if (
        !(await materializeLazyCdTarget(currentDir, targetPath, allowedRoots))
      )
        return undefined;
      return await fs.stat(targetPath);
    } catch {
      return undefined;
    }
  }
}
