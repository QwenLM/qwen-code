/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as childProcess from 'node:child_process';
import { gitEnv } from '../utils/git-branches.js';
import {
  NO_EXEC_CONFIG,
  getFilterDisabledConfigEnv,
} from '../utils/gitUtils.js';
import { loadSimpleGit } from '../utils/load-simple-git.js';
import type { SimpleGit } from 'simple-git';

export interface WorktreeHasWorkOptions {
  worktreeRoot?: string;
  uncarriedOnly?: boolean;
  waiveSymlinks?: boolean;
}

function safeWorktreeGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...gitEnv(), GIT_ALLOW_PROTOCOL: 'file' };
  for (const key of [
    'GIT_CONFIG_GLOBAL',
    'GIT_CONFIG_NOSYSTEM',
    'GIT_CONFIG_SYSTEM',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

async function getWorktreeSafeSimpleGit(repoPath: string): Promise<SimpleGit> {
  const env = safeWorktreeGitEnv();
  const filterEnv = await getFilterDisabledConfigEnv(repoPath, env);
  Object.assign(env, filterEnv);
  const extraConfig = [
    'core.hooksPath=/dev/null',
    'core.alternateRefsCommand=',
  ];
  const allowConfig = [
    ...extraConfig.map((entry) => entry.slice(0, entry.indexOf('='))),
    ...Object.entries(filterEnv)
      .filter(([key]) => key.startsWith('GIT_CONFIG_KEY_'))
      .map(([, key]) => key),
  ];
  const { simpleGit } = await loadSimpleGit();
  return simpleGit(repoPath, {
    config: extraConfig,
    allowConfig,
    allowEnvironment: Object.keys(filterEnv),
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
  const env = safeWorktreeGitEnv();
  Object.assign(env, await getFilterDisabledConfigEnv(cwd, env));
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    childProcess.execFile(
      'git',
      [...NO_EXEC_CONFIG, ...args],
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
