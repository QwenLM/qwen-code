/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import * as path from 'node:path';

export function findLazyWorktreeRoot(cwd: string): string | undefined {
  let current = path.resolve(cwd);
  for (;;) {
    const parent = path.dirname(current);
    if (
      path.basename(parent) === 'worktrees' &&
      path.basename(path.dirname(parent)) === '.qwen'
    )
      return current;
    if (parent === current) return undefined;
    current = parent;
  }
}

export function lazyWorktreePendingPath(cwd: string): string | undefined {
  const root = findLazyWorktreeRoot(cwd);
  if (!root) return undefined;
  const parent = path.dirname(root);
  return path.join(
    parent,
    '..',
    '..',
    '.git',
    'worktrees',
    path.basename(root),
    'qwen-lazy',
  );
}

export function isLazyWorktreeSync(cwd: string): boolean {
  const pending = lazyWorktreePendingPath(cwd);
  return pending !== undefined && existsSync(pending);
}

export async function isLazyWorktree(cwd: string) {
  return isLazyWorktreeSync(cwd);
}

export function isLazyWorktreeSupportedPlatform(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === 'linux';
}
