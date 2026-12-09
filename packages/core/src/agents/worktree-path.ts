/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { tryRealpath } from '../utils/paths.js';

export { tryRealpath as canonicalExternalWorktreePath };

export const WORKTREE_CHANGED_AFTER_PRE_TOOL_USE =
  'The worktree changed after PreToolUse. Retry the Agent call.';

export type ResolvePreToolUseWorktree = (
  workingDir: string,
  absolutePath: string,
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
  const absolutePath = path.resolve(targetDir, workingDir);
  const canonicalPath = resolveWorktree
    ? resolveWorktree(workingDir, absolutePath)
    : tryRealpath(absolutePath);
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
