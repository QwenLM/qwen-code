/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { managedExtensionEnvironment } from '@qwen-code/serve/managed-extension-environment.js';
import { isPathWithinRoots } from './personal-worker-policy.js';
import { isSafePresenceBaseDirectory } from './personal-worker-runtime-presence.js';

async function makeCommandHomeWritable(directory: string): Promise<void> {
  await fs.chmod(directory, 0o700);
  const entries = await fs
    .readdir(directory, { withFileTypes: true })
    .catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await makeCommandHomeWritable(path.join(directory, entry.name));
    }
  }
}

export async function createPersonalCommandEnvironment(
  canonicalRoot: string,
  allowedRoots: readonly string[],
) {
  const tmp = os.tmpdir();
  if (!path.isAbsolute(tmp)) throw new Error('Invalid temporary directory');
  const parent = await fs.realpath(tmp);
  let workspaceRoot: string;
  try {
    workspaceRoot = await fs.realpath(canonicalRoot);
  } catch {
    throw new Error('Unavailable user command workspace');
  }
  const roots: string[] = [];
  for (const root of allowedRoots) {
    try {
      roots.push(await fs.realpath(root));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const uid = process.getuid?.();
  if (
    !isPathWithinRoots(workspaceRoot, roots) ||
    isPathWithinRoots(parent, roots) ||
    (process.platform !== 'win32' &&
      (uid === undefined || !isSafePresenceBaseDirectory(parent, uid)))
  ) {
    throw new Error('Unsafe user command temporary directory');
  }
  const home = await fs.mkdtemp(path.join(parent, 'qwen-pw-command-'));
  try {
    const created = await fs.lstat(home, { bigint: true });
    if (!created.isDirectory() || (await fs.realpath(home)) !== home) {
      throw new Error('Invalid user command home');
    }
    const env = managedExtensionEnvironment(process.env, home, {
      TMPDIR: home,
      TEMP: home,
      TMP: home,
    });
    if (process.platform === 'win32' && process.env['SystemRoot']) {
      env['SystemRoot'] = process.env['SystemRoot'];
    }
    return {
      env,
      cleanupPath: home,
      async dispose() {
        // The command can move its HOME. Never touch a replacement directory.
        const stillOwned = async () => {
          const current = await fs
            .lstat(home, { bigint: true })
            .catch((error) => {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                return undefined;
              }
              throw error;
            });
          return (
            current?.isDirectory() === true &&
            current.dev === created.dev &&
            current.ino === created.ino &&
            current.birthtimeNs === created.birthtimeNs
          );
        };
        if (!(await stillOwned())) return;
        try {
          await fs.rm(home, { recursive: true, force: true });
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'EACCES' && code !== 'EPERM') throw error;
          if (!(await stillOwned())) return;
          await makeCommandHomeWritable(home);
          if (!(await stillOwned())) return;
          await fs.rm(home, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    await fs.rmdir(home).catch(() => {});
    throw error;
  }
}
