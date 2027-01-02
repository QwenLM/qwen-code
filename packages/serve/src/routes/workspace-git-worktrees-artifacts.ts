/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsPromises from 'node:fs/promises';
import * as path from 'node:path';

export interface WorktreeArtifactMarkers {
  hasNodeModules: boolean;
  hasDist: boolean;
}

async function rootEntryExists(target: string): Promise<boolean> {
  try {
    await fsPromises.lstat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Lightweight O(1) root-level artifact markers for a linked worktree.
 *
 * Probes only `node_modules` and `dist` at the worktree root (two `lstat`
 * calls, never a recursive walk). Unreadable or missing paths report `false`
 * so the listing stays fail-open.
 */
export async function detectWorktreeArtifactMarkers(
  worktreePath: string,
): Promise<WorktreeArtifactMarkers> {
  const [hasNodeModules, hasDist] = await Promise.all([
    rootEntryExists(path.join(worktreePath, 'node_modules')),
    rootEntryExists(path.join(worktreePath, 'dist')),
  ]);
  return { hasNodeModules, hasDist };
}
