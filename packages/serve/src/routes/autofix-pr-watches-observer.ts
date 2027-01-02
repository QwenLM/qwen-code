/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { watch, type FSWatcher } from 'node:fs';
import { lstat, statfs } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { STATE_FILE_RE } from '../support/commands/autofix-pr/status.js';

const MAX_HANDLES = 2_048;
let handleCount = 0;

export interface ColdWorktreeWatch {
  revision: number;
  verifiedRevision: number;
  rearm: boolean;
  membershipChanged: boolean;
  failed: boolean;
  coversCurrentDirectories(): Promise<boolean>;
  close(): void;
}

export async function supportsColdWorktreeWatch(
  path: string,
): Promise<boolean> {
  if (process.platform !== 'linux') return false;
  try {
    const { type } = await statfs(path);
    return type === 0xef53 || type === 0x58465342;
  } catch {
    return false;
  }
}

async function directoryChain(root: string): Promise<string[]> {
  const chain: string[] = [];
  let device: number | undefined;
  for (const path of [root, join(root, '.qwen'), join(root, '.qwen', 'tmp')]) {
    const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (info === undefined && chain.length > 0) break;
    if (!info?.isDirectory() || (device !== undefined && info.dev !== device)) {
      return [];
    }
    device = info.dev;
    chain.push(`${info.dev}:${info.ino}`);
  }
  return chain;
}

export async function startColdWorktreeWatch(
  root: string,
): Promise<ColdWorktreeWatch | null> {
  const handles: FSWatcher[] = [];
  let closed = false;
  let installedChain: string[] = [];
  let installedGitEntry: string | undefined;
  const gitIdentity = async () => {
    const entry = await lstat(join(root, '.git'));
    return `${entry.dev}:${entry.ino}:${entry.mtimeMs}:${entry.ctimeMs}:${entry.size}`;
  };
  const entry: ColdWorktreeWatch = {
    revision: 0,
    verifiedRevision: -1,
    rearm: false,
    membershipChanged: false,
    failed: false,
    async coversCurrentDirectories() {
      if (closed || entry.rearm) return false;
      try {
        const [chain, gitEntry] = await Promise.all([
          directoryChain(root),
          gitIdentity(),
        ]);
        return (
          !closed &&
          !entry.rearm &&
          gitEntry === installedGitEntry &&
          chain.length === installedChain.length &&
          chain.every((id, i) => id === installedChain[i])
        );
      } catch {
        return false;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      handleCount -= handles.length;
      for (const handle of handles) handle.close();
    },
  };
  const fail = () => {
    if (closed) return;
    entry.failed = true;
    entry.revision++;
    entry.close();
  };

  try {
    if (!(await supportsColdWorktreeWatch(root))) return null;
    [installedChain, installedGitEntry] = await Promise.all([
      directoryChain(root),
      gitIdentity(),
    ]);
    if (
      installedChain.length === 0 ||
      handleCount + installedChain.length > MAX_HANDLES
    ) {
      return null;
    }

    const paths = [root, join(root, '.qwen'), join(root, '.qwen', 'tmp')];
    for (const [level, path] of paths
      .slice(0, installedChain.length)
      .entries()) {
      const handle = watch(path, { persistent: false }, (event, name) => {
        if (closed) return;
        const selfChanged =
          name === null || (event === 'rename' && name === basename(path));
        const membershipChanged =
          level === 0 && (selfChanged || name === '.git');
        const rearm =
          selfChanged ||
          membershipChanged ||
          (level === 0 && name === '.qwen') ||
          (level === 1 && name === 'tmp');
        if (
          rearm ||
          (level === 2 && name !== null && STATE_FILE_RE.test(name))
        ) {
          entry.revision++;
          entry.rearm ||= rearm;
          entry.membershipChanged ||= membershipChanged;
        }
      });
      handles.push(handle);
      handleCount++;
      handle.on('error', fail);
      handle.on('close', fail);
    }

    if (await entry.coversCurrentDirectories()) return entry;
  } catch {
    // An unavailable watch keeps the stat-based validation path.
  }
  entry.close();
  return null;
}

export function snapshotColdWatchRevisions(
  watches: Iterable<ColdWorktreeWatch | null> = [],
): Map<ColdWorktreeWatch, number> {
  const revisions = new Map<ColdWorktreeWatch, number>();
  for (const watch of watches) if (watch) revisions.set(watch, watch.revision);
  return revisions;
}

export function matchesColdWatchRevisions(
  before: ReadonlyMap<ColdWorktreeWatch, number>,
  after: ReadonlyMap<ColdWorktreeWatch, number>,
): boolean {
  if (before.size !== after.size) return false;
  for (const [watch, revision] of before) {
    if (after.get(watch) !== revision) return false;
  }
  return true;
}
