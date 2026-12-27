/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateAndCanonicalizeWorkspaceInput } from './run-qwen-serve.js';
import {
  isMissingOrNotDirectoryWorkspaceError,
  WorkspaceDirectoryUnavailableError,
} from './serve-option-validation.js';

describe('workspace unavailable error classification', () => {
  it('classifies typed errors and raw errno codes without message matching', () => {
    expect(
      isMissingOrNotDirectoryWorkspaceError(
        new WorkspaceDirectoryUnavailableError('unavailable'),
      ),
    ).toBe(true);
    expect(
      isMissingOrNotDirectoryWorkspaceError(
        Object.assign(new Error('missing'), { code: 'ENOENT' }),
      ),
    ).toBe(true);
    expect(
      isMissingOrNotDirectoryWorkspaceError(
        Object.assign(new Error('not a dir'), { code: 'ENOTDIR' }),
      ),
    ).toBe(true);
    expect(
      isMissingOrNotDirectoryWorkspaceError(
        new Error('Invalid --workspace "/x": directory does not exist.'),
      ),
    ).toBe(false);
    expect(
      isMissingOrNotDirectoryWorkspaceError(
        new Error('Invalid --workspace "/x": exists but is not a directory.'),
      ),
    ).toBe(false);
    expect(
      isMissingOrNotDirectoryWorkspaceError(
        Object.assign(new Error('denied'), { code: 'EACCES' }),
      ),
    ).toBe(false);
  });

  it('throws typed errors for missing paths and regular files', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'qws-val-typed-'));
    try {
      const missing = path.join(tmpDir, 'missing');
      const file = path.join(tmpDir, 'file');
      await writeFile(file, 'x');
      for (const candidate of [missing, file]) {
        let caught: unknown;
        try {
          validateAndCanonicalizeWorkspaceInput(candidate);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(WorkspaceDirectoryUnavailableError);
        expect(isMissingOrNotDirectoryWorkspaceError(caught)).toBe(true);
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')(
    'does not misclassify permission-denied paths containing missing-dir wording',
    async () => {
      if (typeof process.getuid === 'function' && process.getuid() === 0) {
        return;
      }
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'qws-val-eacces-'));
      const blockedParent = path.join(
        tmpDir,
        'parent: directory does not exist.',
      );
      const leaf = path.join(blockedParent, 'ws');
      await mkdir(leaf, { recursive: true });
      await chmod(blockedParent, 0o000);
      try {
        let caught: unknown;
        try {
          validateAndCanonicalizeWorkspaceInput(leaf);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(Error);
        const message = (caught as Error).message;
        expect(message).toContain(': directory does not exist.');
        expect(message).toContain('permission denied');
        expect(caught).not.toBeInstanceOf(WorkspaceDirectoryUnavailableError);
        expect(isMissingOrNotDirectoryWorkspaceError(caught)).toBe(false);
      } finally {
        await chmod(blockedParent, 0o700);
        await rm(tmpDir, { recursive: true, force: true });
      }
    },
  );
});
