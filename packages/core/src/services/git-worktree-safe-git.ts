/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gitEnv, runGitCapture } from '../utils/git-branches.js';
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

/**
 * Run a repository status probe with repository-configured filters disabled so
 * clean/smudge commands cannot run during index refresh.
 */
export function runWorktreeStatusNoExec(
  cwd: string,
  args: readonly string[],
  maxBuffer = 64 * 1024 * 1024,
): Promise<{ stdout: string; stderr: string }> {
  const env = gitEnv();
  return getFilterDisabledConfigArgs(cwd, env).then((filterConfig) =>
    runGitCapture(
      cwd,
      [...NO_EXEC_CONFIG, ...filterConfig, ...args],
      env,
      maxBuffer,
    ),
  );
}
