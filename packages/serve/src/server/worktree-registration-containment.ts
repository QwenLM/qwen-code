/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fsSync, { promises as fs } from 'node:fs';
import path from 'node:path';
import { readWorktreeSessionMarkerStrict } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { canonicalPath } from './worktree-sidecar-index.js';
import {
  acquireWorktreeOwnershipOp,
  listActiveWorktreeOwnershipRoots,
} from './worktree-ownership-op.js';

function canonicalizeExistingAncestor(candidate: string): string {
  const resolved = path.resolve(candidate);
  const tail: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const real = fsSync.realpathSync(current);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function isPathWithinOrEqual(root: string, target: string): boolean {
  if (root === target) return true;
  const rel = path.relative(root, target);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

async function discoverContainmentRoots(
  canonicalCwd: string,
): Promise<Set<string>> {
  const roots = new Set<string>();
  for (let candidate = canonicalCwd; ; candidate = path.dirname(candidate)) {
    const marker = await readWorktreeSessionMarkerStrict(candidate);
    if (marker.state === 'valid') roots.add(canonicalPath(candidate));
    const parent = path.dirname(candidate);
    if (parent === candidate) break;
  }
  // A concurrent checkout removal can unlink `.qwen-session` before its
  // subdirectories are gone. Any in-flight ownership op covering an ancestor
  // of `canonicalCwd` still holds its canonical root in the process table,
  // so serialize on it as well.
  for (const activeRoot of listActiveWorktreeOwnershipRoots()) {
    if (isPathWithinOrEqual(activeRoot, canonicalCwd)) {
      roots.add(activeRoot);
    }
  }
  return roots;
}

export async function withWorkspaceRegistrationContainment<T>(
  workspaceCwd: string,
  publish: () => T | Promise<T>,
): Promise<T> {
  const canonicalCwd = canonicalizeExistingAncestor(workspaceCwd);
  let heldRoots = new Set<string>();
  let releases: Array<() => void> = [];
  const releaseAll = (): void => {
    for (let index = releases.length - 1; index >= 0; index -= 1) {
      releases[index]!();
    }
    releases = [];
    heldRoots = new Set<string>();
  };

  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const discovered = await discoverContainmentRoots(canonicalCwd);
      let needsRelock = false;
      for (const root of discovered) {
        if (!heldRoots.has(root)) {
          needsRelock = true;
          break;
        }
      }
      if (!needsRelock) break;
      const merged = new Set<string>([...heldRoots, ...discovered]);
      releaseAll();
      for (const root of [...merged].sort()) {
        releases.push(await acquireWorktreeOwnershipOp(root));
        heldRoots.add(root);
      }
      if (attempt === 2) {
        const finalRoots = await discoverContainmentRoots(canonicalCwd);
        for (const root of finalRoots) {
          if (!heldRoots.has(root)) {
            throw new Error(
              'worktree ownership lock did not stabilize before registration',
            );
          }
        }
      }
    }

    let stat;
    try {
      stat = await fs.stat(canonicalCwd);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new Error('workspace directory vanished before registration');
      }
      throw error;
    }
    if (!stat.isDirectory()) {
      throw new Error('workspace directory vanished before registration');
    }
    return await publish();
  } finally {
    releaseAll();
  }
}
