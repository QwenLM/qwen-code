/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { NO_EXEC_CONFIG } from '../utils/gitUtils.js';
import { runGitCapture } from '../utils/git-branches.js';
import {
  hasFilterAttributes,
  runGitWithFilterNeutralization,
} from '../utils/git-safe-exec.js';
import * as safeGit from './git-worktree-safe-git.js';
import { isLazyWorktree } from './lazy-worktree.js';

export async function runWorktreeStatusProbe(
  worktreePath: string,
  args: string[],
  maxBuffer?: number,
): Promise<{ stdout: string; stderr: string }> {
  if (await isLazyWorktree(worktreePath)) {
    const tracked = (
      await runGitCapture(
        worktreePath,
        [...NO_EXEC_CONFIG, 'ls-files', '-z'],
        undefined,
        64 * 1024 * 1024,
      )
    ).stdout
      .split('\0')
      .filter(Boolean);
    if (await hasFilterAttributes(worktreePath, tracked)) {
      throw new Error(
        'Lazy worktree filter attributes require manual recovery',
      );
    }
    return runGitWithFilterNeutralization(worktreePath, args, { maxBuffer });
  }
  return safeGit.runWorktreeStatusNoExec(worktreePath, args, maxBuffer);
}
