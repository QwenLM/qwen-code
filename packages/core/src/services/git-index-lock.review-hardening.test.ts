/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareTemporaryIndexCopy } from './git-index-lock.js';

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
}));

describe('prepareTemporaryIndexCopy review-hardening coverage', () => {
  let tmpDir: string;
  let indexPath: string;

  const trackCreatedLeaseDirs = (): string[] => {
    const originalMkdtemp = fs.mkdtemp;
    const createdDirs: string[] = [];
    vi.spyOn(fs, 'mkdtemp').mockImplementation(async (prefix, options) => {
      const dir = await originalMkdtemp(prefix, options as never);
      if (String(prefix).includes('qwen-stash-index-')) {
        createdDirs.push(dir);
      }
      return dir;
    });
    return createdDirs;
  };

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-prep-review-unit-'));
    const gitDir = path.join(tmpDir, '.git');
    await fs.mkdir(gitDir, { recursive: true });
    indexPath = path.join(gitDir, 'index');
    await fs.writeFile(indexPath, 'DIRC');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('returns locked and cleans the temp dir when index.lock appears during the copy', async () => {
    const originalCopyFile = fs.copyFile;
    vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (...args) => {
      await originalCopyFile(...args);
      await fs.writeFile(`${indexPath}.lock`, '');
    });
    const createdDirs = trackCreatedLeaseDirs();
    const result = await prepareTemporaryIndexCopy(tmpDir, {
      knownIndexPath: indexPath,
      shadowCache: null,
    });
    expect(result).toEqual({ kind: 'locked', lockPath: `${indexPath}.lock` });
    expect(createdDirs).toHaveLength(1);
    await expect(fs.lstat(createdDirs[0]!)).rejects.toThrow();
  });

  it('falls back for oversized indexes and copy failures', async () => {
    const createdDirs = trackCreatedLeaseDirs();
    await fs.truncate(indexPath, 64 * 1024 * 1024 + 1);
    expect(
      await prepareTemporaryIndexCopy(tmpDir, {
        knownIndexPath: indexPath,
        shadowCache: null,
      }),
    ).toEqual({ kind: 'fallback' });
    expect(createdDirs).toHaveLength(0);

    await fs.writeFile(indexPath, 'DIRC');
    vi.spyOn(fs, 'copyFile').mockRejectedValueOnce(new Error('EIO'));
    expect(
      await prepareTemporaryIndexCopy(tmpDir, {
        knownIndexPath: indexPath,
        shadowCache: null,
      }),
    ).toEqual({ kind: 'fallback' });
    expect(createdDirs).toHaveLength(1);
    await expect(fs.lstat(createdDirs[0]!)).rejects.toThrow();
  });

  it('falls back and cleans the temp dir when mtime restoration fails', async () => {
    vi.spyOn(fs, 'utimes').mockRejectedValueOnce(new Error('EPERM'));
    const createdDirs = trackCreatedLeaseDirs();
    expect(
      await prepareTemporaryIndexCopy(tmpDir, {
        knownIndexPath: indexPath,
        shadowCache: null,
      }),
    ).toEqual({ kind: 'fallback' });
    expect(createdDirs).toHaveLength(1);
    await expect(fs.lstat(createdDirs[0]!)).rejects.toThrow();
  });
});
