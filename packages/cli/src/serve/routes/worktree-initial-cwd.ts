/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

const WORKTREE_INITIAL_CWD_REJECTION_KINDS = new Set([
  'directory_not_found',
  'directory_not_trusted',
  'restrictive_sandbox',
  'containment_violation',
]);

function canonicalizeAllowedRoot(candidate: string): string {
  try {
    return fs.realpathSync(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

export async function resolveWorktreeCreateAllowedRoots(
  workspaceCwd: string,
  worktreeRootSegments: readonly string[],
  getRepoTopLevel: () => Promise<string | null>,
): Promise<string[]> {
  const allowedRoots = [
    canonicalizeAllowedRoot(path.join(workspaceCwd, ...worktreeRootSegments)),
  ];
  let repoTop: string | null = null;
  try {
    repoTop = await getRepoTopLevel();
  } catch {
    // Not a git repo or getRepoTopLevel unavailable.
  }
  if (repoTop && repoTop !== workspaceCwd) {
    allowedRoots.push(
      canonicalizeAllowedRoot(path.join(repoTop, ...worktreeRootSegments)),
    );
  }
  return allowedRoots;
}

export function getWorktreeInitialCwdRejectionKind(
  err: unknown,
): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const errorKind = (err as { data?: { errorKind?: unknown } }).data?.errorKind;
  return typeof errorKind === 'string' &&
    WORKTREE_INITIAL_CWD_REJECTION_KINDS.has(errorKind)
    ? errorKind
    : undefined;
}
