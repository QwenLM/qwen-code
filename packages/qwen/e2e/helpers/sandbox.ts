/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Only these variables reach the CLI from the developer's or runner's shell,
// so a local OPENAI_API_KEY or QWEN_* setting cannot change a result.
const INHERITED_ENV = ['PATH', 'LANG', 'LC_ALL', 'TERM'];

export interface Sandbox {
  readonly root: string;
  readonly home: string;
  readonly project: string;
  /** Base environment for the CLI: HOME, XDG, temp and git config all point inside the sandbox. */
  readonly env: Record<string, string>;
  writeUserSettings(settings: Record<string, unknown>): Promise<void>;
  cleanup(): Promise<void>;
}

export async function createSandbox(): Promise<Sandbox> {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-e2e-')),
  );
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const tmp = path.join(root, 'tmp');
  await Promise.all([home, project, tmp].map((dir) => fs.mkdir(dir)));

  const env: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    TMPDIR: tmp,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'),
    NO_COLOR: '1',
  };
  for (const name of INHERITED_ENV) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }

  execFileSync('git', ['init', '-q'], { cwd: project, env });

  return {
    root,
    home,
    project,
    env,
    async writeUserSettings(settings) {
      const dir = path.join(home, '.qwen');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, 'settings.json'),
        JSON.stringify(settings, null, 2),
      );
    },
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  };
}
