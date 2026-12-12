/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { getErrnoCode } from './errors.js';

/**
 * Shared filesystem-safety guards for destructive maintenance sweeps.
 *
 * Both empty-project-directory reclamation and expired tool-result cleanup
 * delete directories under a managed root. Keeping the guards here means a
 * future hardening lands once for every caller instead of per copy.
 */

/** Resolves symlinks, returning `undefined` when the path cannot be resolved. */
export async function safeRealpath(
  targetPath: string,
): Promise<string | undefined> {
  try {
    return await fs.realpath(targetPath);
  } catch {
    return undefined;
  }
}

export type PathCheckOutcome = 'ok' | 'missing' | 'unsafe' | 'error';

/**
 * Re-validates every path component from `managedRoot` down to `targetDir` via
 * `lstat` (plus `realpath` parent containment) immediately before `rmdir`,
 * narrowing the intermediate-symlink-swap window between scan and delete.
 * Note: Node.js lacks `unlinkat(AT_REMOVEDIR)`, so a same-user concurrent
 * swap inside the single `rmdir(path)` syscall remains a POSIX platform limit.
 */
export async function verifyNoSymlinkAncestors(
  managedRoot: string,
  realManagedRoot: string | undefined,
  targetDir: string,
): Promise<PathCheckOutcome> {
  const rel = path.relative(managedRoot, targetDir);
  if (
    !rel ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return 'unsafe';
  }

  let cur = managedRoot;
  for (const segment of rel.split(path.sep)) {
    cur = path.join(cur, segment);
    let st;
    try {
      st = await fs.lstat(cur);
    } catch (error) {
      return getErrnoCode(error) === 'ENOENT' ? 'missing' : 'error';
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return 'unsafe';
    }
  }

  if (realManagedRoot) {
    const realParent = await safeRealpath(path.dirname(targetDir));
    if (!realParent) {
      return 'missing';
    }
    const parentRel = path.relative(realManagedRoot, realParent);
    if (
      parentRel === '..' ||
      parentRel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(parentRel)
    ) {
      return 'unsafe';
    }
  }

  return 'ok';
}
