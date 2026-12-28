/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as childProcess from 'node:child_process';
import { gitEnv } from '../utils/git-branches.js';
import {
  NO_EXEC_CONFIG,
  getFilterDisabledConfigArgs,
  getFilterDisabledConfigSettings,
} from '../utils/gitUtils.js';
import { loadSimpleGit } from '../utils/load-simple-git.js';
import type { SimpleGit } from 'simple-git';

export interface WorktreeHasWorkOptions {
  worktreeRoot?: string;
  uncarriedOnly?: boolean;
  waiveSymlinks?: boolean;
}

export function safeWorktreeGitEnv(
  purpose: 'status' | 'mutation',
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...gitEnv(), GIT_ALLOW_PROTOCOL: 'file' };
  for (const [key, value] of Object.entries(process.env)) {
    const name = key.toLowerCase();
    if (
      name === 'git_config_global' ||
      name === 'git_config_nosystem' ||
      name === 'git_config_system' ||
      (purpose === 'status' && name === 'xdg_config_home')
    ) {
      env[key] = value;
    }
  }
  return env;
}

async function getWorktreeSafeSimpleGit(repoPath: string): Promise<SimpleGit> {
  const env = safeWorktreeGitEnv('mutation');
  const extraConfig = [
    'core.hooksPath=/dev/null',
    'core.alternateRefsCommand=',
    ...(await getFilterDisabledConfigSettings(repoPath, env)),
  ];
  const allowConfig = extraConfig.map((entry) =>
    entry.slice(0, entry.indexOf('=')),
  );
  const { simpleGit } = await loadSimpleGit();
  return simpleGit(repoPath, {
    config: extraConfig,
    allowConfig,
    unsafe: { allowUnsafeFsMonitor: true },
  }).env(env);
}

/**
 * Run a repository-local worktree git command without letting repository
 * config execute programs: hooks/fsmonitor/diff/filter settings are
 * overridden, only the file protocol is allowed, and the repository
 * environment is scrubbed.
 */
export async function runWorktreeGitNoExec(
  repoPath: string,
  args: readonly string[],
): Promise<void> {
  const git = await getWorktreeSafeSimpleGit(repoPath);
  await git.raw([...args]);
}

/**
 * Create a worktree without letting repository config execute programs.
 */
export function addWorktreeNoExec(
  repoPath: string,
  args: readonly string[],
): Promise<void> {
  return runWorktreeGitNoExec(repoPath, args);
}

export function removeWorktreeNoExec(
  repoPath: string,
  worktreePath: string,
  force: boolean,
): Promise<void> {
  return runWorktreeGitNoExec(repoPath, [
    'worktree',
    'remove',
    worktreePath,
    ...(force ? ['--force'] : []),
  ]);
}

/**
 * Run a repository status probe with repository-configured filters disabled so
 * clean/smudge commands cannot run during index refresh.
 */
export async function runWorktreeStatusNoExec(
  cwd: string,
  args: readonly string[],
  maxBuffer = 64 * 1024 * 1024,
): Promise<{ stdout: string; stderr: string }> {
  const env = safeWorktreeGitEnv('status');
  const filterConfig = await getFilterDisabledConfigArgs(cwd, env);
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    childProcess.execFile(
      'git',
      [...NO_EXEC_CONFIG, ...filterConfig, ...args],
      { cwd, env, encoding: 'utf8', maxBuffer, timeout: 30_000 },
      (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
  });
}
