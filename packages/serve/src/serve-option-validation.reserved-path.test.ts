/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  canonicalizePathIfPresent,
  isReservedConversationWorkspacePath,
} from './serve-option-validation.js';

describe('isReservedConversationWorkspacePath', () => {
  it.skipIf(process.platform === 'win32')(
    'matches canonical candidates when the reserved root under a symlinked parent is unmaterialized',
    async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'qws-reserved-'));
      const realParent = path.join(tmpDir, 'real');
      const aliasParent = path.join(tmpDir, 'alias');
      await mkdir(realParent);
      await symlink(realParent, aliasParent);
      const configuredRoot = path.join(aliasParent, 'conversations');
      const canonicalRoot = path.join(realParent, 'conversations');
      try {
        expect(
          isReservedConversationWorkspacePath(canonicalRoot, configuredRoot),
        ).toBe(true);
        expect(
          isReservedConversationWorkspacePath(
            path.join(canonicalRoot, 'nested'),
            configuredRoot,
          ),
        ).toBe(true);
        expect(
          isReservedConversationWorkspacePath(
            path.join(aliasParent, 'conversations', 'nested'),
            canonicalRoot,
          ),
        ).toBe(true);
        expect(
          isReservedConversationWorkspacePath(
            path.join(realParent, 'elsewhere'),
            configuredRoot,
          ),
        ).toBe(false);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'resolves symlinks inside a link target before applying ..',
    async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'qws-target-'));
      const storeDir = path.join(tmpDir, 'store');
      const docsConv = path.join(tmpDir, 'docs', 'conv');
      const relativeAlias = path.join(tmpDir, 'alias');
      const absoluteAlias = path.join(tmpDir, 'alias-abs');
      await mkdir(path.join(storeDir, 'sub'), { recursive: true });
      await mkdir(docsConv, { recursive: true });
      await symlink(path.join('store', 'sub'), path.join(tmpDir, 'jump'));
      await symlink(`jump${path.sep}..${path.sep}docs`, relativeAlias);
      await symlink(
        `${tmpDir}${path.sep}jump${path.sep}..${path.sep}docs`,
        absoluteAlias,
      );
      const canonicalStoreDocs = path.join(
        realpathSync.native(tmpDir),
        'store',
        'docs',
      );
      const canonicalStoreConv = path.join(canonicalStoreDocs, 'conv');
      const assertAliases = () => {
        for (const alias of [relativeAlias, absoluteAlias]) {
          const configuredRoot = path.join(alias, 'conv');
          expect(canonicalizePathIfPresent(alias)).toBe(canonicalStoreDocs);
          expect(canonicalizePathIfPresent(`${alias}${path.sep}`)).toBe(
            canonicalStoreDocs,
          );
          expect(canonicalizePathIfPresent(configuredRoot)).toBe(
            canonicalStoreConv,
          );
          expect(
            isReservedConversationWorkspacePath(docsConv, configuredRoot),
          ).toBe(false);
          expect(
            isReservedConversationWorkspacePath(
              path.join(tmpDir, 'store', 'docs', 'conv'),
              configuredRoot,
            ),
          ).toBe(true);
          expect(
            isReservedConversationWorkspacePath(
              canonicalStoreConv,
              configuredRoot,
            ),
          ).toBe(true);
        }
      };
      try {
        assertAliases();
        await mkdir(path.join(storeDir, 'docs'));
        assertAliases();
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    },
  );
});

describe('canonicalizePathIfPresent', () => {
  it.skipIf(process.platform === 'win32')(
    'resolves symlinks exposed after collapsing a missing .. tail',
    async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'qws-dotdot-'));
      const realDir = path.join(tmpDir, 'real');
      const targetDir = path.join(realDir, 'targetdir');
      const conv = path.join(realDir, 'conv');
      const alias = path.join(realDir, 'alias');
      await mkdir(targetDir, { recursive: true });
      await symlink(targetDir, conv);
      await symlink(`ghost${path.sep}..${path.sep}conv`, alias);
      const candidate = `${realDir}${path.sep}ghost${path.sep}..${path.sep}conv`;
      const canonicalTarget = realpathSync.native(targetDir);
      try {
        expect(canonicalizePathIfPresent(candidate)).toBe(canonicalTarget);
        expect(canonicalizePathIfPresent(alias)).toBe(canonicalTarget);
        expect(isReservedConversationWorkspacePath(candidate, targetDir)).toBe(
          true,
        );
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'returns a finite fallback for a cyclic symlink',
    async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'qws-cycle-'));
      const realDir = path.join(tmpDir, 'real');
      const aliasDir = path.join(tmpDir, 'alias');
      const first = path.join(realDir, 'first');
      const second = path.join(realDir, 'second');
      await mkdir(realDir);
      await symlink(realDir, aliasDir);
      await symlink(second, first);
      await symlink(first, second);
      try {
        expect(canonicalizePathIfPresent(path.join(aliasDir, 'first'))).toBe(
          path.join(realpathSync.native(realDir), 'first'),
        );
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'falls back to the lexical path when a symlink chain exceeds the hop budget',
    async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'qws-chain-'));
      const links = Array.from({ length: 300 }, (_, index) =>
        path.join(tmpDir, `link-${index}`),
      );
      for (let index = 0; index < links.length - 1; index += 1) {
        await symlink(links[index + 1]!, links[index]!);
      }
      try {
        expect(canonicalizePathIfPresent(links[0]!)).toBe(links[0]!);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    },
  );
});
