/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GitShadowIndexCache,
  readIndexFingerprint,
} from './git-shadow-index-cache.js';

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
}));

describe('GitShadowIndexCache review-hardening coverage', () => {
  let rootDir: string;
  let baseDir: string;
  let cache: GitShadowIndexCache;
  let leasedDirs: string[];
  let fixtureCounter = 0;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-shadow-review-'));
    baseDir = path.join(rootDir, 'base');
    await fs.mkdir(baseDir);
    cache = new GitShadowIndexCache({ baseDir });
    leasedDirs = [];
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of leasedDirs) {
      await fs.rm(dir, { recursive: true, force: true });
    }
    await cache.clear();
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  async function createFixture(content = 'SOURCE', refreshed = 'REFRESHED') {
    const id = ++fixtureCounter;
    const dir = path.join(rootDir, `fixture-${id}`);
    await fs.mkdir(dir);
    const sourceIndexPath = path.join(dir, 'index');
    const refreshedPath = path.join(dir, 'refreshed');
    await fs.writeFile(sourceIndexPath, content);
    await fs.writeFile(refreshedPath, refreshed);
    const fingerprint = await readIndexFingerprint(sourceIndexPath);
    expect(fingerprint).not.toBeNull();
    return {
      sourceIndexPath,
      sourceLockPath: `${sourceIndexPath}.lock`,
      refreshedPath,
      fingerprint: fingerprint!,
    };
  }

  const listCacheFiles = async (): Promise<string[]> => {
    const files: string[] = [];
    for (const dirName of await fs.readdir(baseDir)) {
      if (!dirName.startsWith('qwen-shadow-index-cache-')) continue;
      for (const file of await fs.readdir(path.join(baseDir, dirName))) {
        files.push(path.join(baseDir, dirName, file));
      }
    }
    return files;
  };

  const listLeaseDirs = async (): Promise<string[]> =>
    (await fs.readdir(baseDir)).filter((e) =>
      e.startsWith('qwen-stash-index-'),
    );

  it('fails open to miss when lease temp-dir creation fails', async () => {
    const fixture = await createFixture();
    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );
    expect(cache.size).toBe(1);
    const beforeFiles = await listCacheFiles();

    vi.spyOn(fs, 'mkdtemp').mockRejectedValueOnce(new Error('ENOSPC'));
    const result = await cache.lease(
      fixture.sourceIndexPath,
      fixture.sourceLockPath,
      fixture.fingerprint,
    );
    expect(result).toEqual({ kind: 'miss' });
    expect(cache.size).toBe(1);
    expect(await listCacheFiles()).toEqual(beforeFiles);
  });

  it('evicts and misses when lease mtime restoration fails', async () => {
    const fixture = await createFixture();
    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );
    expect(cache.size).toBe(1);

    vi.spyOn(fs, 'utimes').mockRejectedValueOnce(new Error('EPERM'));
    const result = await cache.lease(
      fixture.sourceIndexPath,
      fixture.sourceLockPath,
      fixture.fingerprint,
    );
    expect(result).toEqual({ kind: 'miss' });
    expect(cache.size).toBe(0);
    expect(await listCacheFiles()).toEqual([]);
    expect(await listLeaseDirs()).toEqual([]);
  });

  it('skips caching and leaves no files when store mtime restoration fails', async () => {
    const fixture = await createFixture();
    vi.spyOn(fs, 'utimes').mockRejectedValueOnce(new Error('EPERM'));
    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );
    expect(cache.size).toBe(0);
    expect(await listCacheFiles()).toEqual([]);
  });

  it('skips caching when index.lock appears during the store copy', async () => {
    const fixture = await createFixture();
    const originalCopyFile = fs.copyFile;
    vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (...args) => {
      await originalCopyFile(...args);
      await fs.writeFile(fixture.sourceLockPath, '');
    });
    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );
    expect(cache.size).toBe(0);
    expect(await listCacheFiles()).toEqual([]);
  });

  it('drops stashes from an in-flight store when clear() runs concurrently', async () => {
    const fixture = await createFixture();
    const originalCopyFile = fs.copyFile;
    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let releaseCopy!: () => void;
    const copyReleased = new Promise<void>((resolve) => {
      releaseCopy = resolve;
    });
    vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (...args) => {
      signalStarted();
      await copyReleased;
      await originalCopyFile(...args);
    });

    const storePromise = cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );
    await started;
    const clearPromise = cache.clear();
    releaseCopy();
    await Promise.all([storePromise, clearPromise]);

    expect(cache.size).toBe(0);
    expect(await listCacheFiles()).toEqual([]);
    expect(
      (await fs.readdir(baseDir)).filter((e) =>
        e.startsWith('qwen-shadow-index-cache-'),
      ),
    ).toEqual([]);
  });

  it('does not evict a newer entry when a superseded in-flight lease fails', async () => {
    const fixture = await createFixture('SOURCE-V1', 'REFRESHED-V1');
    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );
    expect(cache.size).toBe(1);

    let signalStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    let rejectCopy!: (error: Error) => void;
    const copyFailed = new Promise<never>((_, reject) => {
      rejectCopy = reject;
    });
    vi.spyOn(fs, 'copyFile').mockImplementationOnce(async () => {
      signalStarted();
      await copyFailed;
    });

    const staleLease = cache.lease(
      fixture.sourceIndexPath,
      fixture.sourceLockPath,
      fixture.fingerprint,
    );
    await started;

    await fs.writeFile(fixture.sourceIndexPath, 'SOURCE-V2');
    const newFp = await readIndexFingerprint(fixture.sourceIndexPath);
    expect(newFp).not.toBeNull();
    await fs.writeFile(fixture.refreshedPath, 'REFRESHED-V2');
    await cache.store(fixture.sourceIndexPath, newFp!, fixture.refreshedPath);
    expect(cache.size).toBe(1);

    rejectCopy(new Error('ENOENT'));
    expect(await staleLease).toEqual({ kind: 'miss' });
    expect(cache.size).toBe(1);

    const hit = await cache.lease(
      fixture.sourceIndexPath,
      fixture.sourceLockPath,
      newFp!,
    );
    expect(hit.kind).toBe('hit');
    if (hit.kind === 'hit') {
      leasedDirs.push(hit.tempDir);
      expect(await fs.readFile(hit.tempIndexPath, 'utf8')).toBe('REFRESHED-V2');
    }
  });
});
