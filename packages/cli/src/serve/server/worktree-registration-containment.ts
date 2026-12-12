/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { readWorktreeSessionMarkerStrict } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { canonicalPath } from './worktree-sidecar-index.js';
import { acquireWorktreeOwnershipOp } from './worktree-ownership-op.js';

export async function withWorkspaceRegistrationContainment<T>(
  workspaceCwd: string,
  publish: () => T | Promise<T>,
): Promise<T> {
  const canonicalCwd = canonicalPath(workspaceCwd);
  const roots = new Set<string>();
  for (let candidate = canonicalCwd; ; candidate = path.dirname(candidate)) {
    const marker = await readWorktreeSessionMarkerStrict(candidate);
    if (marker.state === 'valid') roots.add(canonicalPath(candidate));
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
  }
  const releases: Array<() => void> = [];
  try {
    for (const root of [...roots].sort()) {
      releases.push(await acquireWorktreeOwnershipOp(root));
    }
    if (roots.size > 0) {
      let stat;
      try {
        stat = await fs.stat(canonicalCwd);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          throw new Error('workspace directory vanished before registration');
        }
        throw error;
      }
      if (!stat.isDirectory()) {
        throw new Error('workspace directory vanished before registration');
      }
    }
    return await publish();
  } finally {
    for (let index = releases.length - 1; index >= 0; index -= 1) {
      releases[index]!();
    }
  }
}
