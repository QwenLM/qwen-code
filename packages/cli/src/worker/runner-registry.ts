/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from './personal-worker-policy.js';

// All profiles of a login must see the same runners, even when invoked
// from shells with different HOME or XDG settings.
export function loginHome() {
  try {
    return os.userInfo().homedir;
  } catch {
    // A container UID may have no passwd entry.
    return os.homedir();
  }
}

export function runnerRegistryDir() {
  return path.join(loginHome(), '.qwen', 'worker-runners');
}

async function checkRegistry(dir: string) {
  const stat = await fs.lstat(dir);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0
  ) {
    throw new Error(
      `Expected a private runner directory (mode 0700) at ${dir}.`,
    );
  }
}

interface RunningRunner {
  pairing: string;
  paths: string[];
}

export async function registerRunner(
  record: RunningRunner,
  signal: AbortSignal,
) {
  const dir = runnerRegistryDir();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await checkRegistry(dir);
  const file = path.join(dir, `${process.pid}-${randomUUID()}.json`);
  // Publish only the path snapshot. Never persist the worker or manager
  // configuration: both can contain credentials.
  await writeFileAtomic(file, JSON.stringify(record), signal);
  return () => fs.rm(file, { force: true });
}

export async function* runningRunners(): AsyncGenerator<RunningRunner> {
  const dir = runnerRegistryDir();
  const names = await fs.readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  if (!names.length) return;
  await checkRegistry(dir);
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    const pid = Number(/^([1-9]\d*)-[a-f0-9-]+\.json$/.exec(name)?.[1]);
    if (!Number.isSafeInteger(pid) || pid > 2_147_483_647) {
      throw new Error(`Invalid runner record at ${file}.`);
    }
    const handle = await fs
      .open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      )
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
    if (!handle) continue; // The owner exited after readdir.
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.uid !== process.getuid?.()) {
        throw new Error(`Cannot read runner record at ${file}.`);
      }
      // A hard kill can skip cleanup. Probe without delivering a signal and
      // only discard a record when the OS confirms the owner is gone.
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        await fs.rm(file, { force: true });
        continue;
      }
      const record: RunningRunner = JSON.parse(await handle.readFile('utf8'));
      if (
        typeof record?.pairing !== 'string' ||
        !path.isAbsolute(record.pairing) ||
        !Array.isArray(record.paths) ||
        !record.paths.length ||
        !record.paths.every((p) => typeof p === 'string' && path.isAbsolute(p))
      ) {
        throw new Error(`Invalid runner record at ${file}.`);
      }
      yield record;
    } finally {
      await handle.close();
    }
  }
}
