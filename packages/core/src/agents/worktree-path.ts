/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync } from 'node:fs';
import path from 'node:path';

export type ResolvePreToolUseWorktree = (
  workingDir: string,
  absolutePath: string,
) => string | undefined;

export function canonicalExternalWorktreePath(
  absolutePath: string,
): string | undefined {
  try {
    return realpathSync.native(absolutePath);
  } catch {
    return undefined;
  }
}

export function getExternalWorktreePathsForMatching(
  workingDir: string,
  targetDir: string,
  resolveWorktree?: ResolvePreToolUseWorktree,
): readonly string[] | undefined {
  const absolutePath = path.resolve(targetDir, workingDir);
  const canonicalPath = resolveWorktree
    ? resolveWorktree(workingDir, absolutePath)
    : canonicalExternalWorktreePath(absolutePath);
  if (canonicalPath === undefined) return undefined;

  const paths = [
    workingDir,
    absolutePath,
    canonicalPath,
    path.relative(targetDir, absolutePath) || '.',
    path.relative(targetDir, canonicalPath) || '.',
  ];
  return [
    ...new Set(
      paths.flatMap((value) => [value, value.replaceAll(path.sep, '/')]),
    ),
  ];
}
