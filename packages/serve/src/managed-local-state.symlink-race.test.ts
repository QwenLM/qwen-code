/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import type { MakeDirectoryOptions } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openManagedLocalState } from './managed-local-state.js';

const execFileAsync = promisify(execFile);

const race = vi.hoisted(() => ({
  beforeMkdir: undefined as ((directory: string) => Promise<void>) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    mkdir: async (directory: string, options?: MakeDirectoryOptions) => {
      const hook = race.beforeMkdir;
      if (hook) {
        race.beforeMkdir = undefined;
        await hook(directory);
      }
      await actual.mkdir(directory, options);
    },
  };
});

describe.skipIf(process.platform === 'win32')(
  'Managed local state symlink race',
  () => {
    let temporary: string;
    beforeEach(async () => {
      temporary = await mkdtemp(path.join(os.tmpdir(), 'managed-local-race-'));
    });
    afterEach(async () => {
      vi.unstubAllEnvs();
      await rm(temporary, { recursive: true, force: true });
    });

    it('re-validates after mkdir when the canonical path escapes through a swapped symlink', async () => {
      const home = path.join(temporary, 'home');
      await mkdir(home, { recursive: true });
      const project = path.join(temporary, 'project');
      await mkdir(project, { recursive: true });
      await execFileAsync('git', ['-C', project, 'init', '-q'], {
        env: {
          PATH: process.env['PATH'],
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
          LC_ALL: 'C',
        },
      });
      const raceParent = path.join(temporary, 'race');
      await mkdir(raceParent, { recursive: true });
      const requested = path.join(raceParent, 'data');
      const canonicalProject = await realpath(project);
      vi.stubEnv('HOME', home);
      vi.stubEnv('QWEN_HOME', '');

      race.beforeMkdir = async (directory) => {
        if (path.resolve(directory) !== requested) return;
        await rm(raceParent, { recursive: true, force: true });
        await symlink(project, raceParent);
      };

      await expect(
        openManagedLocalState(requested, { cliVersion: '0.30.5' }),
      ).rejects.toThrow(path.join(canonicalProject, '.git'));
    });
  },
);
