/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Only these variables reach the child from the developer's or runner's shell,
// so a local OPENAI_API_KEY or QWEN_* setting cannot change a result.
const INHERITED_ENV = ['PATH', 'LANG', 'LC_ALL', 'TERM', 'SystemRoot'];

export interface Sandbox {
  readonly home: string;
  /** The workspace the child is started in, a new git repository. */
  readonly project: string;
  /** Where the daemon and the child keep the sessions. */
  readonly runtimeDir: string;
  /** The temp directory of the child. */
  readonly tmp: string;
  /** HOME, XDG, temp and git config all point inside the sandbox. */
  readonly env: Record<string, string>;
  cleanup(): Promise<void>;
}

export function directoryIdentityFromStat(
  canonicalPath: string,
  { dev: device, ino }: Pick<Stats, 'dev' | 'ino'>,
) {
  // The daemon sends 0 for an unverifiable inode.
  const inode = Number.isSafeInteger(ino) && ino > 0 ? ino : 0;
  return { canonicalPath, device, inode };
}

export async function createSandbox(): Promise<Sandbox> {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-acp-conformance-')),
  );
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const runtimeDir = path.join(root, 'runtime');
  const tmp = path.join(root, 'tmp');
  await Promise.all(
    [home, project, runtimeDir, tmp].map((dir) => fs.mkdir(dir)),
  );

  const env: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    NO_COLOR: '1',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  };
  for (const name of INHERITED_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }

  execFileSync('git', ['init', '-q'], { cwd: project, env });

  return {
    home,
    project,
    runtimeDir,
    tmp,
    env,
    // The child's last writes can race the removal.
    cleanup: () => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }),
  };
}
