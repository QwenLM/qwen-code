/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isSubpath } from '@qwen-code/qwen-code-core/utils/paths.js';
import { findLazyWorktreeRoot } from '@qwen-code/qwen-code-core/services/lazy-worktree-paths.js';

export async function materializeLazyCdTarget(
  currentDir: string,
  targetPath: string,
): Promise<boolean> {
  const lazyRoot = findLazyWorktreeRoot(currentDir);
  if (!lazyRoot || !isSubpath(lazyRoot, targetPath)) return false;
  const { materializeLazyWorktree } = await import(
    '@qwen-code/qwen-code-core/services/lazy-worktree.js'
  );
  await materializeLazyWorktree(lazyRoot);
  return true;
}
