/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, promises as fsp } from 'node:fs';
import * as path from 'node:path';

export function findLazyWorktreeRoot(cwd: string): string | undefined {
  let current = path.resolve(cwd);
  for (;;) {
    const parent = path.dirname(current);
    if (
      path.basename(parent) === 'worktrees' &&
      path.basename(path.dirname(parent)) === '.qwen'
    )
      return current;
    if (parent === current) return undefined;
    current = parent;
  }
}

export function lazyWorktreePendingPath(cwd: string): string | undefined {
  const root = findLazyWorktreeRoot(cwd);
  if (!root) return undefined;
  const parent = path.dirname(root);
  return path.join(
    parent,
    '..',
    '..',
    '.git',
    'worktrees',
    path.basename(root),
    'qwen-lazy',
  );
}

export function isLazyWorktreeSync(cwd: string): boolean {
  const pending = lazyWorktreePendingPath(cwd);
  return pending !== undefined && existsSync(pending);
}

export async function isLazyWorktree(cwd: string) {
  return isLazyWorktreeSync(cwd);
}

export function isLazyWorktreeSupportedPlatform(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === 'linux';
}

const MAX_SYMLINK_HOPS = 40;

async function resolvePathFollowingSymlinks(
  absolute: string,
  hops: { count: number },
): Promise<string | undefined> {
  const root = path.parse(absolute).root;
  const parts = absolute.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    const next = path.join(current, parts[i]!);
    let stat: Awaited<ReturnType<typeof fsp.lstat>>;
    try {
      stat = await fsp.lstat(next);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined;
      return path.join(current, ...parts.slice(i));
    }
    if (!stat.isSymbolicLink()) {
      current = next;
      continue;
    }
    if (++hops.count > MAX_SYMLINK_HOPS) return undefined;
    let target: string;
    try {
      target = await fsp.readlink(next);
    } catch {
      return undefined;
    }
    const targetPath = path.resolve(path.dirname(next), target);
    const remaining = parts.slice(i + 1);
    return resolvePathFollowingSymlinks(
      remaining.length ? path.resolve(targetPath, ...remaining) : targetPath,
      hops,
    );
  }
  return fsp.realpath(current).catch(() => current);
}

export async function canonicalizeLazyWorktreePath(
  absolute: string,
): Promise<string | undefined> {
  try {
    return await fsp.realpath(absolute);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined;
  }
  return resolvePathFollowingSymlinks(absolute, { count: 0 });
}
