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
  findLazyWorktreeRoot,
  isLazyWorktree,
} from '@qwen-code/qwen-code-core/services/lazy-worktree-paths.js';

export async function materializeLazyCdTarget(
  currentDir: string,
  targetPath: string,
  allowedRoots?: unknown,
): Promise<boolean> {
  let lazyRoot = findLazyWorktreeRoot(currentDir);
  if (!lazyRoot || !isSubpath(lazyRoot, targetPath))
    lazyRoot = findLazyWorktreeRoot(targetPath);
  if (!lazyRoot || !isSubpath(lazyRoot, targetPath)) return false;
  if (
    Array.isArray(allowedRoots) &&
    allowedRoots.length > 0 &&
    !allowedRoots.some(
      (root) =>
        typeof root === 'string' &&
        isSubpath(path.resolve(root), path.resolve(targetPath)),
    )
  )
    return false;
  if (!(await isLazyWorktree(lazyRoot))) return false;
  const { hasDeferredLazyPath, materializeLazyWorktree } = await import(
    '@qwen-code/qwen-code-core/services/lazy-worktree.js'
  );
  if (!(await hasDeferredLazyPath(lazyRoot, targetPath))) return false;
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
