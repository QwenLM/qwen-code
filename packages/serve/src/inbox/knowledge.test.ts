/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  link,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadInboxKnowledge } from './knowledge.js';

it('bounds project-only text and file excerpts and refuses traversal and symlinks', async ({
  onTestFinished,
}) => {
  const temp = await mkdtemp(join(await realpath(tmpdir()), 's5-'));
  onTestFinished(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'w');
  await mkdir(root);
  const workspaceId = 'w';
  const signal = new AbortController().signal;
  const read = (path: string) =>
    loadInboxKnowledge(
      [
        { workspaceId: 'other', path: 'missing' },
        { workspaceId, text: 't'.repeat(8000) },
        { workspaceId, path },
      ],
      { workspaceId, root },
      signal,
    );
  const outside = join(temp, 'outside');
  await writeFile(outside, 'private');
  await writeFile(join(root, 'guide'), 'g'.repeat(10000));
  expect(await read('guide')).toEqual(['t'.repeat(4096), 'g'.repeat(4096)]);
  await writeFile(join(root, 'guide'), '界'.repeat(2000));
  expect((await read('guide'))[1]).toBe('界'.repeat(1365));
  for (const path of [
    '../outside',
    outside,
    'C:\\outside',
    '..\\outside',
    'missing',
    '.',
  ])
    await expect(read(path)).rejects.toThrow();
  await expect(
    loadInboxKnowledge(
      Array(9).fill({ workspaceId, text: 'x' }),
      { workspaceId, root },
      signal,
    ),
  ).rejects.toThrow();
  if (process.platform === 'win32') return;
  await symlink(outside, join(root, 'file'));
  await symlink(temp, join(root, 'dir'));
  await expect(read('file')).rejects.toThrow();
  await expect(read('dir/outside')).rejects.toThrow();
  await link(outside, join(root, 'hard'));
  await expect(read('hard')).rejects.toThrow();
});
