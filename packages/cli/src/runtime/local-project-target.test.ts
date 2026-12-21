/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rename, rm, symlink } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { expect, it } from 'vitest';
import {
  assertLocalProjectDirectory,
  prepareLocalProjectTarget,
} from './local-project-target.js';

it.each(['existing', 'empty', 'git'] as const)(
  'canonicalizes the approved %s target and rejects a replaced directory',
  async (kind) => {
    const root = await mkdtemp(
      join(realpathSync.native(tmpdir()), 'qwen-project-target-'),
    );
    const actual = join(root, 'actual');
    const alias = join(root, 'alias');
    try {
      await mkdir(actual);
      await symlink(actual, alias, 'junction');
      const existing = kind === 'existing';
      const target = prepareLocalProjectTarget(
        existing ? alias : join(alias, 'new'),
        kind,
      );
      expect(target.path).toBe(existing ? actual : join(actual, 'new'));
      const directory = existing ? target.path : dirname(target.path);
      expect(() =>
        assertLocalProjectDirectory(directory, target.expectedDirectory),
      ).not.toThrow();
      await rename(actual, join(root, 'moved'));
      await mkdir(actual);
      expect(() =>
        assertLocalProjectDirectory(directory, target.expectedDirectory),
      ).toThrow('Workspace directory changed before registration');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('rejects ambiguous paths that traverse parent segments', () => {
  expect(() =>
    prepareLocalProjectTarget(
      [realpathSync.native(tmpdir()), 'symlink', '..', 'new'].join(sep),
      'empty',
    ),
  ).toThrow('parent-directory segments');
});
