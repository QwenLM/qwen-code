/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isReservedConversationWorkspacePath } from './serve-option-validation.js';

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
});
