/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  clearGitIgnoredCacheForTesting,
  getGitIgnoredPaths,
} from '../server/git-ignored.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

let directory: string;
let repo: string;

beforeEach(async () => {
  directory = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-ignore-deep-')),
  );
  repo = path.join(directory, 'repo');
  await fs.mkdir(repo);
  execFileSync('git', ['init', '--quiet'], { cwd: repo });
});

afterEach(async () => {
  clearGitIgnoredCacheForTesting();
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

// 160 nested segments exceed the Windows MAX_PATH budget for a temp checkout.
it.skipIf(process.platform === 'win32')(
  'keeps caching ignore verdicts for paths deeper than 128 ancestor directories',
  async () => {
    const deep = Array.from({ length: 160 }, (_, i) => `d${i}`).join('/');
    await fs.mkdir(path.join(repo, deep), { recursive: true });
    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n');

    const exec = vi.mocked(execFile);
    exec.mockClear();
    const paths = [`${deep}/a.log`, `${deep}/a.ts`];
    const ignored = [`${deep}/a.log`];
    expect(await getGitIgnoredPaths(repo, paths, process.env)).toEqual(ignored);
    expect(await getGitIgnoredPaths(repo, paths, process.env)).toEqual(ignored);
    expect(exec).toHaveBeenCalledTimes(1);
  },
);
