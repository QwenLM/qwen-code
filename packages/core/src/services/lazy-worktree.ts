/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import lockfile from 'proper-lockfile';
import { isNodeError } from '../utils/errors.js';
import { gitEnv, runGit } from '../utils/git-branches.js';
import { NO_EXEC_CONFIG, readFirstLineNoFollow } from '../utils/gitUtils.js';
import {
  DEFAULT_CONTEXT_FILENAME,
  AGENT_CONTEXT_FILENAME,
} from '../utils/memory-constants.js';
import { getQwenIgnoreFileNames } from '../utils/qwenIgnoreParser.js';

const startup = new Set([
  AGENT_CONTEXT_FILENAME,
  DEFAULT_CONTEXT_FILENAME,
  '.gitignore',
  ...getQwenIgnoreFileNames(),
]);
const commit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function exists(file: string) {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if (
      isNodeError(error) &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    )
      return false;
    throw error;
  }
}

export async function planLazyCheckout(root: string, base: string) {
  if (process.platform !== 'linux' || !commit.test(base)) return undefined;
  try {
    const gitDir = path.join(root, '.git');
    if (
      !(await fs.lstat(gitDir)).isDirectory() ||
      (await fs.realpath(root)) !== root
    )
      return undefined;
    if (
      (await exists(path.join(root, '.husky'))) ||
      (await exists(path.join(gitDir, 'info/attributes')))
    )
      return undefined;
    const config = await runGit(root, ['config', '--list', '--name-only']);
    if (
      /^(core\.(sparsecheckout|worktree|fsmonitor)|extensions\.worktreeconfig|index\.sparse)$/m.test(
        config,
      )
    )
      return undefined;
    const hooks = path.join(gitDir, 'hooks');
    if (
      /^core\.hookspath$/m.test(config) &&
      (await runGit(root, ['config', 'core.hooksPath'])).trim() !== hooks
    )
      return undefined;
    if (
      (await exists(hooks)) &&
      (await fs.readdir(hooks)).some((name) => !name.endsWith('.sample'))
    )
      return undefined;
    if (
      await runGit(root, [
        'status',
        '--porcelain',
        '--untracked-files=all',
        '--ignore-submodules=none',
      ])
    )
      return undefined;
    await runGit(root, ['diff-index', '--quiet', '--cached', base, '--']);
    const listing = await runGit(root, ['ls-files', '-v', '--stage', '-z']);
    const deferred: string[] = [];
    for (const record of listing.split('\0')) {
      if (!record) continue;
      if (
        !/^H 100(?:644|755) [0-9a-f]+ 0\t/.test(record) ||
        record.includes('\uFFFD')
      )
        return undefined;
      const name = record.slice(record.indexOf('\t') + 1);
      if (startup.has(name)) {
        if (
          name.endsWith('.md') &&
          (await runGit(root, ['show', `${base}:${name}`])).includes('@')
        )
          return undefined;
      } else {
        if (
          startup.has(path.basename(name)) ||
          /(^|\/)(\.qwen|\.claude|\.agents|\.husky|\.mcp\.json|\.gitattributes|\.gitmodules|\.qwen-session)(\/|$)/.test(
            name,
          )
        )
          return undefined;
        deferred.push(name);
      }
    }
    if (
      !deferred.length ||
      (await runGit(root, ['rev-parse', 'HEAD'])).trim() !== base
    )
      return undefined;
    return deferred;
  } catch {
    return undefined;
  }
}

function pendingPath(cwd: string) {
  const parent = path.dirname(cwd);
  if (
    path.basename(parent) !== 'worktrees' ||
    path.basename(path.dirname(parent)) !== '.qwen'
  )
    return undefined;
  return path.join(
    parent,
    '..',
    '..',
    '.git',
    'worktrees',
    path.basename(cwd),
    'qwen-lazy',
  );
}

export async function isLazyWorktree(cwd: string) {
  const pending = pendingPath(cwd);
  return pending !== undefined && (await exists(pending));
}

async function gitPaths(cwd: string, args: string[], files: string[]) {
  const command = promisify(execFile)(
    'git',
    [...NO_EXEC_CONFIG, ...args, '-z', '--stdin'],
    {
      cwd,
      env: gitEnv(),
      timeout: 120000,
    },
  );
  let stdinError: unknown;
  command.child.stdin!.on('error', (error) => {
    stdinError = error;
  });
  command.child.stdin!.end(files.join('\0') + '\0');
  await command;
  if (stdinError) throw stdinError;
}

async function verifyCheckout(cwd: string, pending: string, base: string) {
  const admin = path.dirname(pending);
  if (
    !commit.test(base) ||
    (await fs.realpath(cwd)) !== cwd ||
    (await fs.realpath(admin)) !== admin ||
    (await readFirstLineNoFollow(path.join(admin, 'gitdir'))) !==
      path.join(cwd, '.git') ||
    (await readFirstLineNoFollow(path.join(cwd, '.git'))) !==
      `gitdir: ${admin}` ||
    (await readFirstLineNoFollow(path.join(admin, 'HEAD'))) !== base ||
    (
      await runGit(cwd, [
        'rev-parse',
        '--absolute-git-dir',
        '--show-toplevel',
        'HEAD',
      ])
    ).trimEnd() !== [admin, cwd, base].join('\n')
  )
    throw new Error('Lazy worktree identity or base changed');
}

export async function initializeLazyCheckout(
  cwd: string,
  base: string,
  deferred: string[],
) {
  const pending = pendingPath(cwd)!;
  await verifyCheckout(cwd, pending, base);
  await runGit(cwd, ['read-tree', base]);
  await gitPaths(cwd, ['update-index', '--skip-worktree'], deferred);
  await runGit(cwd, ['checkout-index', '--all']);
  await fs.writeFile(pending, base, { flag: 'wx', mode: 0o600 });
}

async function verifyLazyIndex(cwd: string, pending: string, listing: string) {
  const base = await readFirstLineNoFollow(pending);
  if (!base) throw new Error('Missing lazy worktree metadata');
  await verifyCheckout(cwd, pending, base);
  await runGit(cwd, ['diff-index', '--quiet', '--cached', base, '--']);
  const files: string[] = [];
  for (const entry of listing.split('\0')) {
    if (!entry) continue;
    const name = entry.slice(2);
    if (
      startup.has(name)
        ? !entry.startsWith('H ')
        : !entry.startsWith('S ') || name.includes('\uFFFD')
    )
      throw new Error('Lazy worktree index changed');
    if (entry.startsWith('S ')) files.push(name);
  }
  if (!files.length) throw new Error('Missing lazy worktree index');
  return { base, files };
}

export async function matchesLazyIndex(cwd: string, listing: string) {
  const pending = pendingPath(cwd);
  if (!pending || !(await exists(pending)) || (await exists(`${pending}.lock`)))
    return false;
  await verifyLazyIndex(cwd, pending, listing);
  return true;
}

export async function materializeLazyWorktree(cwd: string) {
  const pending = pendingPath(cwd);
  if (!pending || !(await exists(pending))) return;
  const release = await lockfile.lock(path.dirname(pending), {
    lockfilePath: `${pending}.lock`,
    retries: { retries: 120, minTimeout: 50, maxTimeout: 1000 },
  });
  try {
    if (!(await exists(pending))) return;
    const { base, files } = await verifyLazyIndex(
      cwd,
      pending,
      await runGit(cwd, ['ls-files', '-v', '-z']),
    );
    const present = new Set(await fs.readdir(cwd));
    if (files.some((name) => present.has(name.split('/', 1)[0])))
      throw new Error('Lazy checkout conflicts with existing worktree files');
    await gitPaths(
      cwd,
      ['checkout-index', '--ignore-skip-worktree-bits'],
      files,
    );
    await gitPaths(cwd, ['update-index', '--no-skip-worktree'], files);
    await verifyCheckout(cwd, pending, base);
    await fs.unlink(pending);
  } finally {
    await release();
  }
}
