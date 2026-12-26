/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gitEnv } from '../utils/git-branches.js';
import {
  NO_EXEC_CONFIG,
  getFilterDisabledConfigArgs,
} from '../utils/gitUtils.js';

const execFileAsync = promisify(execFile);

/**
 * Create a worktree without letting repository config execute programs:
 * hooks/fsmonitor/diff/filter settings are overridden and the repository
 * environment is scrubbed the same way as other worktree git probes.
 */
export async function addWorktreeNoExec(
  repoPath: string,
  args: readonly string[],
): Promise<void> {
  const env = gitEnv();
  const filterConfig = await getFilterDisabledConfigArgs(repoPath, env);
  await execFileAsync(
    'git',
    [
      ...NO_EXEC_CONFIG,
      '-c',
      'core.hooksPath=/dev/null',
      ...filterConfig,
      ...args,
    ],
    {
      cwd: repoPath,
      env,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    },
  );
}
