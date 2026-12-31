/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import {
  cleanupTmpDir,
  createTmpDir,
} from '../test-utils/file-system-test-helpers.js';
import { gitPull, runGit } from './git-branches.js';

it('restores the index and working file when untracked status exceeds 1 MiB', async () => {
  const root = await createTmpDir({ upstream: { 'draft.txt': 'base\n' } });
  onTestFinished(() => cleanupTmpDir(root));
  const upstream = join(root, 'upstream');
  const dir = join(root, 'workspace');
  const env = {
    ...process.env,
    HOME: root,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const git = (cwd: string, ...args: string[]) => runGit(cwd, args, env);
  await git(upstream, 'init', '-b', 'main');
  await git(upstream, 'add', 'draft.txt');
  await git(upstream, 'commit', '-m', 'base');
  await git(root, 'clone', upstream, dir);
  await git(dir, 'config', 'core.autocrlf', 'false');
  await git(upstream, 'commit', '--allow-empty', '-m', 'advance upstream');

  const draft = join(dir, 'draft.txt');
  writeFileSync(draft, 'staged\n');
  await git(dir, 'add', 'draft.txt');
  writeFileSync(draft, 'unstaged\n');
  // Git quotes each non-ASCII byte as four characters in the status listing.
  await git(dir, 'config', 'core.quotePath', 'true');
  const prefix = '文'.repeat(70);
  for (let i = 0; i < 1300; i++) {
    writeFileSync(join(dir, `${prefix}${i}`), '');
  }
  expect(Buffer.byteLength(await git(dir, 'status'))).toBeGreaterThan(
    1024 * 1024,
  );
  const untracked = await git(dir, 'ls-files', '--others', '-z');

  const result = await gitPull(dir, { stash: true }, env);

  expect(result.success).toBe(true);
  expect(result.stashRestoreConflict).toBeUndefined();
  expect(await git(dir, 'rev-parse', 'HEAD')).toBe(
    await git(upstream, 'rev-parse', 'HEAD'),
  );
  expect(await git(dir, 'show', ':draft.txt')).toBe('staged\n');
  expect(readFileSync(draft, 'utf8')).toBe('unstaged\n');
  expect(await git(dir, 'ls-files', '--others', '-z')).toBe(untracked);
  expect(await git(dir, 'stash', 'list')).toBe('');
});
