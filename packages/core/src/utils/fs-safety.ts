/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { getErrnoCode } from './errors.js';
import { isSubpath } from './paths.js';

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
  /**
   * `realpath(managedRoot)`. Fails closed with `'error'` when undefined: an
   * unresolvable managed root means parent containment cannot be verified, so
   * deleting under it is not safe. Containment is never silently skipped.
   */
  realManagedRoot: string | undefined,
  targetDir: string,
): Promise<PathCheckOutcome> {
  if (!realManagedRoot) {
    return 'error';
  }
  const rel = path.relative(managedRoot, targetDir);
  // isSubpath() accepts equal paths, so the root itself needs an explicit
  // rejection here; containment semantics stay owned by isSubpath().
  if (!rel || rel === '.' || !isSubpath(managedRoot, targetDir)) {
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

  const realParent = await safeRealpath(path.dirname(targetDir));
  if (!realParent) {
    return 'missing';
  }
  if (!isSubpath(realManagedRoot, realParent)) {
    return 'unsafe';
  }

  return 'ok';
}
