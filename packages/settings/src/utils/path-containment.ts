/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';

/**
 * True when a `path.relative(root, target)` result stays inside `root`.
 *
 * `..` alone or a `../` prefix escapes; a child whose NAME merely starts with
 * `..` (e.g. `..config`) does not, so a bare `startsWith('..')` reads a legal
 * child as an escape. An absolute result is the Windows other-drive case,
 * where `path.relative` cannot express a `../` walk at all.
 *
 * Kept dependency-free so the serve package and the ACP integration layer can
 * share one escape test instead of each re-deriving it.
 */
export function isContainedRelative(rel: string): boolean {
  return (
    rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  );
}
