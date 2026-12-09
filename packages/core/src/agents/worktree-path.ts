/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import {
  isRedirectorRoutedPath,
  pathHasRedirectorHop,
  tryRealpath,
} from '../utils/paths.js';

export { tryRealpath as canonicalExternalWorktreePath };

export const WORKTREE_CHANGED_AFTER_PRE_TOOL_USE =
  'The worktree changed after PreToolUse. Retry the Agent call.';

export type ResolvePreToolUseWorktree = (
  workingDir: string,
  lookupLocalWorktree: () => string | undefined,
) => string | undefined;

export function agentWorkingDirForMatching(
  input: Readonly<Record<string, unknown>>,
): string | undefined {
  const workingDir = input['working_dir'];
  if (typeof workingDir === 'string' && workingDir.trim() !== '') {
    return workingDir;
  }
  // An isolated launch provisions its directory after PreToolUse.
  return input['isolation'] === 'worktree' ? undefined : '.';
}

export function getExternalWorktreePathsForMatching(
  workingDir: string,
  targetDir: string,
  resolveWorktree?: ResolvePreToolUseWorktree,
): readonly string[] | undefined {
  if (isRedirectorRoutedPath(workingDir)) return undefined;

  const absolutePath = path.resolve(targetDir, workingDir);
  const lookupLocalWorktree = () =>
    pathHasRedirectorHop(absolutePath, true)
      ? undefined
      : tryRealpath(absolutePath);
  const canonicalPath = resolveWorktree
    ? resolveWorktree(workingDir, lookupLocalWorktree)
    : lookupLocalWorktree();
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
