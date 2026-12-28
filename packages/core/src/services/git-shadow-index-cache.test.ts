/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GitShadowIndexCache,
  analyzeIndexStatBaseline,
  defaultGitShadowIndexCache,
  fingerprintEquals,
  readIndexFingerprint,
  type SourceIndexFingerprint,
} from './git-shadow-index-cache.js';

// Make node:fs/promises spy-able for TOCTOU and FICLONE fallback tests while
// keeping real filesystem implementations by default.
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
}));

async function listEntriesWithPrefix(
  dir: string,
  prefix: string,
): Promise<string[]> {
  const entries = await fs.readdir(dir);
  return entries.filter((name) => name.startsWith(prefix));
}

async function listCacheFiles(baseDir: string): Promise<string[]> {
  const cacheDirs = await listEntriesWithPrefix(
    baseDir,
    'qwen-shadow-index-cache-',
  );
  const files: string[] = [];
  for (const dirName of cacheDirs) {
    const dirPath = path.join(baseDir, dirName);
    for (const fileName of await fs.readdir(dirPath)) {
      files.push(path.join(dirPath, fileName));
    }
  }
  return files;
}

function buildIndexBuffer(options: {
  entries: Array<{ path: string; ctimeSec: number; mtimeSec: number }>;
  oidBytes?: 20 | 32;
  version?: 2 | 4;
  extensions?: Array<{ signature: string; payload: Buffer }>;
}): Buffer {
  const oidBytes = options.oidBytes ?? 20;
  const version = options.version ?? 2;
  const header = Buffer.alloc(12);
  header.write('DIRC', 0, 'latin1');
  header.writeUInt32BE(version, 4);
  header.writeUInt32BE(options.entries.length, 8);
  const parts: Buffer[] = [header];
  const fixedBytes = 40 + oidBytes + 2;
  let previousPath = Buffer.alloc(0);
  for (const [index, entrySpec] of options.entries.entries()) {
    const pathBytes = Buffer.from(entrySpec.path, 'utf8');
    const fixed = Buffer.alloc(fixedBytes);
    fixed.writeUInt32BE(entrySpec.ctimeSec, 0);
    fixed.writeUInt32BE(entrySpec.mtimeSec, 8);
    fixed.writeUInt32BE(0o100644, 24);
    fixed.writeUInt32BE(pathBytes.length, 36);
    fixed.writeUInt16BE(Math.min(pathBytes.length, 0xfff), fixedBytes - 2);
    if (version === 4) {
      let stripLength = 0;
      if (index > 0) {
        const max = Math.min(previousPath.length, pathBytes.length);
        while (
          stripLength < max &&
          previousPath[stripLength] === pathBytes[stripLength]
        ) {
          stripLength++;
        }
      }
      const stripBytes: number[] = [];
      let remaining = stripLength;
      let byte = remaining & 0x7f;
      remaining >>= 7;
      while (remaining > 0) {
        stripBytes.unshift(byte | 0x80);
        remaining--;
        byte = remaining & 0x7f;
        remaining >>= 7;
      }
      stripBytes.push(byte);
      parts.push(
        fixed,
        Buffer.from(stripBytes),
        pathBytes.subarray(stripLength),
        Buffer.from([0]),
      );
      previousPath = pathBytes;
    } else {
      const total = (fixedBytes + pathBytes.length + 8) & ~7;
      const padded = Buffer.alloc(total);
      fixed.copy(padded, 0);
      pathBytes.copy(padded, fixedBytes);
      parts.push(padded);
    }
  }
  for (const extension of options.extensions ?? []) {
    const headerPart = Buffer.alloc(8);
    headerPart.write(extension.signature, 0, 'latin1');
    headerPart.writeUInt32BE(extension.payload.length, 4);
    parts.push(headerPart, extension.payload);
  }
  const body = Buffer.concat(parts);
  const checksum = crypto
    .createHash(oidBytes === 32 ? 'sha256' : 'sha1')
    .update(body)
    .digest();
  return Buffer.concat([body, checksum]);
}

describe('analyzeIndexStatBaseline', () => {
  it('extracts max ctime/mtime seconds from v2 and v4 indexes and SHA-256 oid sizes', () => {
    const v2 = buildIndexBuffer({
      entries: [
        { path: 'a.txt', ctimeSec: 100, mtimeSec: 120 },
        { path: 'b.txt', ctimeSec: 150, mtimeSec: 110 },
      ],
    });
    expect(analyzeIndexStatBaseline(v2, 20)).toEqual({
      maxCtimeSeconds: 150,
      maxMtimeSeconds: 120,
    });

    const v4 = buildIndexBuffer({
      version: 4,
      entries: [
        { path: 'dir/a.txt', ctimeSec: 10, mtimeSec: 20 },
        { path: 'dir/ab.txt', ctimeSec: 30, mtimeSec: 40 },
      ],
    });
    expect(analyzeIndexStatBaseline(v4, 20)).toEqual({
      maxCtimeSeconds: 30,
      maxMtimeSeconds: 40,
    });

    const sha256 = buildIndexBuffer({
      oidBytes: 32,
      entries: [{ path: 'c.txt', ctimeSec: 5, mtimeSec: 7 }],
    });
    expect(analyzeIndexStatBaseline(sha256, 32)).toEqual({
      maxCtimeSeconds: 5,
      maxMtimeSeconds: 7,
    });

    const longPath = buildIndexBuffer({
      entries: [
        {
          path: `${'d'.repeat(4096)}/x.txt`,
          ctimeSec: 12,
          mtimeSec: 34,
        },
      ],
    });
    expect(analyzeIndexStatBaseline(longPath, 20)).toEqual({
      maxCtimeSeconds: 12,
      maxMtimeSeconds: 34,
    });
  });

  it('returns null for malformed buffers, unsupported versions, and split-index link extensions', () => {
    expect(analyzeIndexStatBaseline(Buffer.from('DIRC'), 20)).toBeNull();
    expect(
      analyzeIndexStatBaseline(Buffer.from('NOPE000000000000', 'latin1'), 20),
    ).toBeNull();

    const truncated = buildIndexBuffer({
      entries: [{ path: 'a.txt', ctimeSec: 1, mtimeSec: 1 }],
    });
    expect(analyzeIndexStatBaseline(truncated.subarray(0, 20), 20)).toBeNull();
    // Ends exactly after the 5-byte path: missing NUL, padding, and trailer.
    expect(truncated.subarray(0, 79).length).toBe(79);
    expect(analyzeIndexStatBaseline(truncated.subarray(0, 79), 20)).toBeNull();

    const corruptedTrailer = Buffer.from(truncated);
    corruptedTrailer[corruptedTrailer.length - 1] ^= 0xff;
    expect(analyzeIndexStatBaseline(corruptedTrailer, 20)).toBeNull();

    const linked = buildIndexBuffer({
      entries: [{ path: 'a.txt', ctimeSec: 1, mtimeSec: 1 }],
      extensions: [{ signature: 'link', payload: Buffer.alloc(20) }],
    });
    expect(analyzeIndexStatBaseline(linked, 20)).toBeNull();
  });
});

describe('readIndexFingerprint and fingerprintEquals', () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-shadow-fp-test-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  it('reads bigint fingerprint fields for a regular file up to maxBytes', async () => {
    const filePath = path.join(rootDir, 'index');
    await fs.writeFile(filePath, '1234567890');

    const fp = await readIndexFingerprint(filePath, 10);
    expect(fp).not.toBeNull();
    const stat = await fs.lstat(filePath, { bigint: true });
    expect(fp).toEqual({
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
    });
  });

  it('returns null for missing files, directories, symlinks, and oversized files', async () => {
    const missingPath = path.join(rootDir, 'does-not-exist');
    expect(await readIndexFingerprint(missingPath)).toBeNull();

    const subDir = path.join(rootDir, 'dir');
    await fs.mkdir(subDir);
    expect(await readIndexFingerprint(subDir)).toBeNull();

    const targetPath = path.join(rootDir, 'target');
    await fs.writeFile(targetPath, 'hello');
    const symlinkPath = path.join(rootDir, 'link');
    await fs.symlink(targetPath, symlinkPath);
    expect(await readIndexFingerprint(symlinkPath)).toBeNull();

    expect(await readIndexFingerprint(targetPath, 4)).toBeNull();
    expect(await readIndexFingerprint(targetPath, 5)).not.toBeNull();
    expect(await readIndexFingerprint(targetPath, -1)).toBeNull();
    expect(await readIndexFingerprint(targetPath, Number.NaN)).toBeNull();
  });

  it('compares every field in fingerprintEquals', () => {
    const base: SourceIndexFingerprint = {
      dev: 1n,
      ino: 2n,
      size: 3n,
      mtimeNs: 4n,
      ctimeNs: 5n,
    };

    expect(fingerprintEquals(base, { ...base })).toBe(true);
    expect(fingerprintEquals(base, { ...base, dev: 9n })).toBe(false);
    expect(fingerprintEquals(base, { ...base, ino: 9n })).toBe(false);
    expect(fingerprintEquals(base, { ...base, size: 9n })).toBe(false);
    expect(fingerprintEquals(base, { ...base, mtimeNs: 9n })).toBe(false);
    expect(fingerprintEquals(base, { ...base, ctimeNs: 9n })).toBe(false);
  });
});

describe('GitShadowIndexCache', () => {
  let rootDir: string;
  let baseDir: string;
  let repoDir: string;
  let cache: GitShadowIndexCache;
  let leasedDirs: string[];

  async function createCheckoutFixture(
    name: string,
    sourceContent: string,
    refreshedContent: string,
  ): Promise<{
    sourceIndexPath: string;
    sourceLockPath: string;
    refreshedPath: string;
    fingerprint: SourceIndexFingerprint;
  }> {
    const dir = path.join(repoDir, name);
    await fs.mkdir(dir, { recursive: true });
    const sourceIndexPath = path.join(dir, 'index');
    const sourceLockPath = `${sourceIndexPath}.lock`;
    const refreshedPath = path.join(dir, 'refreshed-index');
    await fs.writeFile(sourceIndexPath, sourceContent);
    await fs.writeFile(refreshedPath, refreshedContent);
    const fingerprint = await readIndexFingerprint(sourceIndexPath);
    if (!fingerprint) {
      throw new Error(`Failed to fingerprint fixture ${name}`);
    }
    return { sourceIndexPath, sourceLockPath, refreshedPath, fingerprint };
  }

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'qwen-shadow-cache-test-'),
    );
    baseDir = path.join(rootDir, 'tmp-base');
    repoDir = path.join(rootDir, 'repos');
    await fs.mkdir(baseDir, { recursive: true });
    await fs.mkdir(repoDir, { recursive: true });
    cache = new GitShadowIndexCache({ baseDir });
    leasedDirs = [];
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cache.clear();
    await Promise.all(
      leasedDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  it('stores a refreshed index and leases isolated exclusive copies concurrently', async () => {
    const fixture = await createCheckoutFixture(
      'repo-a',
      'stale-source-bytes',
      'refreshed-shadow-bytes',
    );

    const beforeHit = await cache.lease(
      fixture.sourceIndexPath,
      fixture.sourceLockPath,
      fixture.fingerprint,
    );
    expect(beforeHit).toEqual({ kind: 'miss' });

    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );
    expect(cache.size).toBe(1);

    // Caller removes its own temp refreshed index after store; cache keeps its copy.
    await fs.rm(fixture.refreshedPath);

    const [lease1, lease2] = await Promise.all([
      cache.lease(
        fixture.sourceIndexPath,
        fixture.sourceLockPath,
        fixture.fingerprint,
      ),
      cache.lease(
        fixture.sourceIndexPath,
        fixture.sourceLockPath,
        fixture.fingerprint,
      ),
    ]);

    expect(lease1.kind).toBe('hit');
    expect(lease2.kind).toBe('hit');
    if (lease1.kind !== 'hit' || lease2.kind !== 'hit') return;
    leasedDirs.push(lease1.tempDir, lease2.tempDir);

    expect(lease1.tempDir).not.toBe(lease2.tempDir);
    expect(lease1.tempIndexPath).not.toBe(lease2.tempIndexPath);
    expect(await fs.readFile(lease1.tempIndexPath, 'utf8')).toBe(
      'refreshed-shadow-bytes',
    );
    expect(await fs.readFile(lease2.tempIndexPath, 'utf8')).toBe(
      'refreshed-shadow-bytes',
    );

    // Mutating one leased copy does not affect the other copy or future leases.
    await fs.writeFile(lease1.tempIndexPath, 'mutated-by-caller-1');
    expect(await fs.readFile(lease2.tempIndexPath, 'utf8')).toBe(
      'refreshed-shadow-bytes',
    );

    const lease3 = await cache.lease(
      fixture.sourceIndexPath,
      fixture.sourceLockPath,
      fixture.fingerprint,
    );
    expect(lease3.kind).toBe('hit');
    if (lease3.kind === 'hit') {
      leasedDirs.push(lease3.tempDir);
      expect(await fs.readFile(lease3.tempIndexPath, 'utf8')).toBe(
        'refreshed-shadow-bytes',
      );
    }
  });

  it('rejects a cached shadow index whose bytes were tampered after store', async () => {
    const fixture = await createCheckoutFixture(
      'repo-tampered',
      'source',
      'refreshed-content-for-digest',
    );
    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );
    const files = await listCacheFiles(baseDir);
    expect(files).toHaveLength(1);

    // Flip one bit without changing the size so only content verification catches it.
    const bytes = await fs.readFile(files[0]!);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0x01;
    await fs.writeFile(files[0]!, bytes);

    const result = await cache.lease(
      fixture.sourceIndexPath,
      fixture.sourceLockPath,
      fixture.fingerprint,
    );
    expect(result).toEqual({ kind: 'miss' });
    expect(cache.size).toBe(0);
    expect(await listCacheFiles(baseDir)).toEqual([]);
    expect(await listEntriesWithPrefix(baseDir, 'qwen-stash-index-')).toEqual(
      [],
    );
  });

  it('preserves the refreshed index mtime second through store and lease copies', async () => {
    const fixture = await createCheckoutFixture(
      'repo-mtime-baseline',
      'source',
      'refreshed-mtime-payload',
    );
    const baselineSeconds = 1_700_000_123;
    const baseline = new Date(baselineSeconds * 1000);
    await fs.utimes(fixture.refreshedPath, baseline, baseline);

    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );
    const files = await listCacheFiles(baseDir);
    expect(files).toHaveLength(1);
    expect(Math.floor((await fs.lstat(files[0]!)).mtimeMs / 1000)).toBe(
      baselineSeconds,
    );

    const lease = await cache.lease(
      fixture.sourceIndexPath,
      fixture.sourceLockPath,
      fixture.fingerprint,
    );
    expect(lease.kind).toBe('hit');
    if (lease.kind === 'hit') {
      leasedDirs.push(lease.tempDir);
      expect(
        Math.floor((await fs.lstat(lease.tempIndexPath)).mtimeMs / 1000),
      ).toBe(baselineSeconds);
    }
  });

  it('requires a stable stat baseline when caching: entry ctime/mtime must predate scan start and refresh second', async () => {
    const baselineSeconds = 1_700_000_500;
    const make = async (name: string, index: Buffer) => {
      const fixture = await createCheckoutFixture(name, 'source', 'unused');
      await fs.writeFile(fixture.refreshedPath, index);
      const baseline = new Date(baselineSeconds * 1000);
      await fs.utimes(fixture.refreshedPath, baseline, baseline);
      return fixture;
    };
    const storeWithBaselineCheck = (
      fixture: {
        sourceIndexPath: string;
        fingerprint: SourceIndexFingerprint;
        refreshedPath: string;
      },
      scanStartedAtSeconds = baselineSeconds,
    ) =>
      cache.store(
        fixture.sourceIndexPath,
        fixture.fingerprint,
        fixture.refreshedPath,
        undefined,
        {
          requireStableStatBaseline: {
            oidBytes: 20,
            scanStartedAtSeconds,
          },
        },
      );

    const stable = await make(
      'stable',
      buildIndexBuffer({
        entries: [
          {
            path: 'a.txt',
            ctimeSec: baselineSeconds - 5,
            mtimeSec: baselineSeconds - 5,
          },
          {
            path: 'b.txt',
            ctimeSec: baselineSeconds - 1,
            mtimeSec: baselineSeconds - 2,
          },
        ],
      }),
    );
    await storeWithBaselineCheck(stable);
    expect(cache.size).toBe(1);

    const ctimeSameSecond = await make(
      'unstable-ctime',
      buildIndexBuffer({
        entries: [
          {
            path: 'a.txt',
            ctimeSec: baselineSeconds,
            mtimeSec: baselineSeconds - 5,
          },
        ],
      }),
    );
    await storeWithBaselineCheck(ctimeSameSecond);
    expect(cache.size).toBe(1);

    const mtimeSameSecond = await make(
      'unstable-mtime',
      buildIndexBuffer({
        entries: [
          {
            path: 'a.txt',
            ctimeSec: baselineSeconds - 5,
            mtimeSec: baselineSeconds,
          },
        ],
      }),
    );
    await storeWithBaselineCheck(mtimeSameSecond);
    expect(cache.size).toBe(1);

    const futureMtime = await make(
      'unstable-future',
      buildIndexBuffer({
        entries: [
          {
            path: 'a.txt',
            ctimeSec: baselineSeconds - 5,
            mtimeSec: baselineSeconds + 10,
          },
        ],
      }),
    );
    await storeWithBaselineCheck(futureMtime);
    expect(cache.size).toBe(1);

    const scanStartedSameSecond = await make(
      'unstable-scan-start',
      buildIndexBuffer({
        entries: [
          {
            path: 'a.txt',
            ctimeSec: baselineSeconds - 1,
            mtimeSec: baselineSeconds - 1,
          },
        ],
      }),
    );
    await storeWithBaselineCheck(scanStartedSameSecond, baselineSeconds - 1);
    expect(cache.size).toBe(1);

    const unparseable = await make(
      'unstable-unparseable',
      Buffer.from('not-an-index'),
    );
    await storeWithBaselineCheck(unparseable);
    expect(cache.size).toBe(1);
  });

  it('falls back to COPYFILE_EXCL when COPYFILE_FICLONE is unsupported', async () => {
    const fixture = await createCheckoutFixture(
      'repo-clone-fallback',
      'source',
      'refreshed-payload',
    );
    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );

    const originalCopyFile = fs.copyFile;
    const seenModes: Array<number | undefined> = [];
    vi.spyOn(fs, 'copyFile').mockImplementation(async (src, dest, mode) => {
      seenModes.push(mode);
      if (mode !== undefined && (mode & fsConstants.COPYFILE_FICLONE) !== 0) {
        const err = new Error(
          'Operation not supported',
        ) as NodeJS.ErrnoException;
        err.code = 'ENOTSUP';
        throw err;
      }
      return originalCopyFile(src, dest, mode);
    });

    const result = await cache.lease(
      fixture.sourceIndexPath,
      fixture.sourceLockPath,
      fixture.fingerprint,
    );
    expect(result.kind).toBe('hit');
    if (result.kind === 'hit') {
      leasedDirs.push(result.tempDir);
      expect(await fs.readFile(result.tempIndexPath, 'utf8')).toBe(
        'refreshed-payload',
      );
    }
    expect(seenModes).toEqual([
      fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE,
      fsConstants.COPYFILE_EXCL,
    ]);
  });

  it('does not retry copyFile when the clone attempt fails with EEXIST', async () => {
    const fixture = await createCheckoutFixture(
      'repo-eexist',
      'source',
      'refreshed',
    );
    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );

    const copySpy = vi.spyOn(fs, 'copyFile').mockImplementation(async () => {
      const err = new Error('File exists') as NodeJS.ErrnoException;
      err.code = 'EEXIST';
      throw err;
    });

    const result = await cache.lease(
      fixture.sourceIndexPath,
      fixture.sourceLockPath,
      fixture.fingerprint,
    );
    expect(result).toEqual({ kind: 'miss' });
    expect(copySpy).toHaveBeenCalledTimes(1);
    expect(await listEntriesWithPrefix(baseDir, 'qwen-stash-index-')).toEqual(
      [],
    );
  });

  it('invalidates and deletes stale cached files on content, mtime, or inode change', async () => {
    const fixture = await createCheckoutFixture(
      'repo-change',
      'content-v1',
      'refreshed-v1',
    );
    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );
    expect(await listCacheFiles(baseDir)).toHaveLength(1);

    // 1. Content change (different size / mtime).
    await fs.writeFile(fixture.sourceIndexPath, 'content-v2-longer');
    const fpContentChanged = await readIndexFingerprint(
      fixture.sourceIndexPath,
    );
    expect(fpContentChanged).not.toBeNull();
    expect(
      await cache.lease(
        fixture.sourceIndexPath,
        fixture.sourceLockPath,
        fpContentChanged!,
      ),
    ).toEqual({ kind: 'miss' });
    expect(cache.size).toBe(0);
    expect(await listCacheFiles(baseDir)).toEqual([]);

    // 2. mtime-only change with identical bytes.
    await cache.store(
      fixture.sourceIndexPath,
      fpContentChanged!,
      fixture.refreshedPath,
    );
    expect(await listCacheFiles(baseDir)).toHaveLength(1);

    const bumpedDate = new Date(Date.now() + 60_000);
    await fs.utimes(fixture.sourceIndexPath, bumpedDate, bumpedDate);
    const fpMtimeChanged = await readIndexFingerprint(fixture.sourceIndexPath);
    expect(fpMtimeChanged).not.toBeNull();
    expect(fingerprintEquals(fpContentChanged!, fpMtimeChanged!)).toBe(false);
    expect(
      await cache.lease(
        fixture.sourceIndexPath,
        fixture.sourceLockPath,
        fpMtimeChanged!,
      ),
    ).toEqual({ kind: 'miss' });
    expect(cache.size).toBe(0);
    expect(await listCacheFiles(baseDir)).toEqual([]);

    // 3. Atomic rename replacement (new inode, same content).
    await cache.store(
      fixture.sourceIndexPath,
      fpMtimeChanged!,
      fixture.refreshedPath,
    );
    expect(await listCacheFiles(baseDir)).toHaveLength(1);

    const replacementPath = `${fixture.sourceIndexPath}.new`;
    await fs.writeFile(replacementPath, 'content-v2-longer');
    await fs.utimes(replacementPath, bumpedDate, bumpedDate);
    await fs.rename(replacementPath, fixture.sourceIndexPath);
    const fpInoChanged = await readIndexFingerprint(fixture.sourceIndexPath);
    expect(fpInoChanged).not.toBeNull();
    expect(fpInoChanged!.ino).not.toBe(fpMtimeChanged!.ino);
    expect(
      await cache.lease(
        fixture.sourceIndexPath,
        fixture.sourceLockPath,
        fpInoChanged!,
      ),
    ).toEqual({ kind: 'miss' });
    expect(cache.size).toBe(0);
    expect(await listCacheFiles(baseDir)).toEqual([]);
  });

  it('replaces previous cached file atomically when re-storing the same checkout', async () => {
    const fixture = await createCheckoutFixture(
      'repo-replace',
      'source-1',
      'refreshed-1',
    );
    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );
    const firstFiles = await listCacheFiles(baseDir);
    expect(firstFiles).toHaveLength(1);

    await fs.writeFile(fixture.sourceIndexPath, 'source-2-updated');
    await fs.writeFile(fixture.refreshedPath, 'refreshed-2');
    const fp2 = await readIndexFingerprint(fixture.sourceIndexPath);
    expect(fp2).not.toBeNull();

    await cache.store(fixture.sourceIndexPath, fp2!, fixture.refreshedPath);
    expect(cache.size).toBe(1);

    const secondFiles = await listCacheFiles(baseDir);
    expect(secondFiles).toHaveLength(1);
    expect(secondFiles[0]).not.toBe(firstFiles[0]);

    const leased = await cache.lease(
      fixture.sourceIndexPath,
      fixture.sourceLockPath,
      fp2!,
    );
    expect(leased.kind).toBe('hit');
    if (leased.kind === 'hit') {
      leasedDirs.push(leased.tempDir);
      expect(await fs.readFile(leased.tempIndexPath, 'utf8')).toBe(
        'refreshed-2',
      );
    }
  });

  it('returns locked without leaking tempDir when sourceLockPath exists and skips locked stores', async () => {
    const fixture = await createCheckoutFixture(
      'repo-locked',
      'source',
      'refreshed',
    );

    // Locked during store: skipped and does not create the lazy cache dir.
    await fs.writeFile(fixture.sourceLockPath, '');
    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );
    expect(cache.size).toBe(0);
    expect(
      await listEntriesWithPrefix(baseDir, 'qwen-shadow-index-cache-'),
    ).toEqual([]);

    // Remove lock, store succeeds.
    await fs.rm(fixture.sourceLockPath);
    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );
    expect(cache.size).toBe(1);

    // Re-create lock before lease: returns locked and creates no lease tempDir.
    await fs.writeFile(fixture.sourceLockPath, '');
    const locked = await cache.lease(
      fixture.sourceIndexPath,
      fixture.sourceLockPath,
      fixture.fingerprint,
    );
    expect(locked).toEqual({
      kind: 'locked',
      lockPath: fixture.sourceLockPath,
    });
    expect(await listEntriesWithPrefix(baseDir, 'qwen-stash-index-')).toEqual(
      [],
    );
    // Cache entry stays intact while locked.
    expect(cache.size).toBe(1);
  });

  it('guards against TOCTOU lock appearance and source mutation during lease copy', async () => {
    const fixture = await createCheckoutFixture(
      'repo-toctou-lease',
      'source-v1',
      'refreshed-v1',
    );
    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );

    // Case 1: lock appears while copyFile is in flight.
    const originalCopyFile = fs.copyFile;
    vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (src, dest, mode) => {
      await originalCopyFile(src, dest, mode);
      await fs.writeFile(fixture.sourceLockPath, '');
    });

    const lockedResult = await cache.lease(
      fixture.sourceIndexPath,
      fixture.sourceLockPath,
      fixture.fingerprint,
    );
    expect(lockedResult).toEqual({
      kind: 'locked',
      lockPath: fixture.sourceLockPath,
    });
    expect(await listEntriesWithPrefix(baseDir, 'qwen-stash-index-')).toEqual(
      [],
    );

    await fs.rm(fixture.sourceLockPath);

    // Case 2: source index mutates while copyFile is in flight.
    vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (src, dest, mode) => {
      await originalCopyFile(src, dest, mode);
      await fs.writeFile(fixture.sourceIndexPath, 'source-mutated-mid-copy');
    });

    const missResult = await cache.lease(
      fixture.sourceIndexPath,
      fixture.sourceLockPath,
      fixture.fingerprint,
    );
    expect(missResult).toEqual({ kind: 'miss' });
    expect(cache.size).toBe(0);
    expect(await listEntriesWithPrefix(baseDir, 'qwen-stash-index-')).toEqual(
      [],
    );
    expect(await listCacheFiles(baseDir)).toEqual([]);
  });

  it('guards against TOCTOU source mutation during store copy without leaving staging files', async () => {
    const fixture = await createCheckoutFixture(
      'repo-toctou-store',
      'source-v1',
      'refreshed-v1',
    );
    const originalCopyFile = fs.copyFile;
    vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (src, dest, mode) => {
      await originalCopyFile(src, dest, mode);
      await fs.writeFile(fixture.sourceIndexPath, 'source-changed-mid-store');
    });

    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );
    expect(cache.size).toBe(0);
    expect(await listCacheFiles(baseDir)).toEqual([]);
  });

  it('evicts least-recently-used entry and refreshes recency on lease hit', async () => {
    await cache.clear();
    cache = new GitShadowIndexCache({ baseDir, maxEntries: 2 });

    const repoA = await createCheckoutFixture('lru-a', 'src-a', 'ref-a');
    const repoB = await createCheckoutFixture('lru-b', 'src-b', 'ref-b');
    const repoC = await createCheckoutFixture('lru-c', 'src-c', 'ref-c');

    await cache.store(
      repoA.sourceIndexPath,
      repoA.fingerprint,
      repoA.refreshedPath,
    );
    await cache.store(
      repoB.sourceIndexPath,
      repoB.fingerprint,
      repoB.refreshedPath,
    );
    expect(cache.size).toBe(2);
    expect(await listCacheFiles(baseDir)).toHaveLength(2);

    // Lease A to promote it to most-recently-used, making B the eviction candidate.
    const hitA = await cache.lease(
      repoA.sourceIndexPath,
      repoA.sourceLockPath,
      repoA.fingerprint,
    );
    expect(hitA.kind).toBe('hit');
    if (hitA.kind === 'hit') {
      leasedDirs.push(hitA.tempDir);
    }

    await cache.store(
      repoC.sourceIndexPath,
      repoC.fingerprint,
      repoC.refreshedPath,
    );
    expect(cache.size).toBe(2);
    expect(await listCacheFiles(baseDir)).toHaveLength(2);

    // B was evicted and its file deleted; A and C remain cached.
    expect(
      await cache.lease(
        repoB.sourceIndexPath,
        repoB.sourceLockPath,
        repoB.fingerprint,
      ),
    ).toEqual({ kind: 'miss' });

    const hitA2 = await cache.lease(
      repoA.sourceIndexPath,
      repoA.sourceLockPath,
      repoA.fingerprint,
    );
    const hitC = await cache.lease(
      repoC.sourceIndexPath,
      repoC.sourceLockPath,
      repoC.fingerprint,
    );
    expect(hitA2.kind).toBe('hit');
    expect(hitC.kind).toBe('hit');
    if (hitA2.kind === 'hit') leasedDirs.push(hitA2.tempDir);
    if (hitC.kind === 'hit') leasedDirs.push(hitC.tempDir);
  });

  it('clamps maxEntries to at least 1', async () => {
    await cache.clear();
    cache = new GitShadowIndexCache({ baseDir, maxEntries: 0 });

    const repoA = await createCheckoutFixture('clamp-a', 'src-a', 'ref-a');
    const repoB = await createCheckoutFixture('clamp-b', 'src-b', 'ref-b');

    await cache.store(
      repoA.sourceIndexPath,
      repoA.fingerprint,
      repoA.refreshedPath,
    );
    expect(cache.size).toBe(1);

    await cache.store(
      repoB.sourceIndexPath,
      repoB.fingerprint,
      repoB.refreshedPath,
    );
    expect(cache.size).toBe(1);
    expect(await listCacheFiles(baseDir)).toHaveLength(1);
    expect(
      await cache.lease(
        repoA.sourceIndexPath,
        repoA.sourceLockPath,
        repoA.fingerprint,
      ),
    ).toEqual({ kind: 'miss' });
  });

  it('fails open on lease when the cached file is externally deleted', async () => {
    const fixture = await createCheckoutFixture(
      'repo-deleted-cache-file',
      'source',
      'refreshed',
    );
    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );

    const files = await listCacheFiles(baseDir);
    expect(files).toHaveLength(1);
    await fs.rm(files[0]!);

    const result = await cache.lease(
      fixture.sourceIndexPath,
      fixture.sourceLockPath,
      fixture.fingerprint,
    );
    expect(result).toEqual({ kind: 'miss' });
    expect(cache.size).toBe(0);
    expect(await listEntriesWithPrefix(baseDir, 'qwen-stash-index-')).toEqual(
      [],
    );
  });

  it('validates refreshedTempIndexPath and fails open on store errors', async () => {
    await cache.clear();
    cache = new GitShadowIndexCache({ baseDir, maxIndexBytes: 8 });

    const fixture = await createCheckoutFixture(
      'repo-validate',
      'small',
      '123456789', // 9 bytes > 8
    );

    // Oversized refreshed index is skipped.
    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );
    expect(cache.size).toBe(0);

    // Symlink refreshed index is skipped.
    const smallTarget = path.join(repoDir, 'small-target');
    await fs.writeFile(smallTarget, 'ok');
    const symlinkRefreshed = path.join(repoDir, 'refreshed-symlink');
    await fs.symlink(smallTarget, symlinkRefreshed);
    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      symlinkRefreshed,
    );
    expect(cache.size).toBe(0);

    // Missing refreshed index is skipped without throwing.
    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      path.join(repoDir, 'missing-refreshed'),
    );
    expect(cache.size).toBe(0);

    // Unusable baseDir fails open without throwing.
    const brokenCache = new GitShadowIndexCache({
      baseDir: path.join(rootDir, 'non-existent-base'),
    });
    await expect(
      brokenCache.store(
        fixture.sourceIndexPath,
        fixture.fingerprint,
        smallTarget,
      ),
    ).resolves.toBeUndefined();
    expect(brokenCache.size).toBe(0);
  });

  it('invalidates a single checkout without disturbing other cached entries', async () => {
    const repoA = await createCheckoutFixture('inv-a', 'src-a', 'ref-a');
    const repoB = await createCheckoutFixture('inv-b', 'src-b', 'ref-b');

    await cache.store(
      repoA.sourceIndexPath,
      repoA.fingerprint,
      repoA.refreshedPath,
    );
    await cache.store(
      repoB.sourceIndexPath,
      repoB.fingerprint,
      repoB.refreshedPath,
    );
    expect(cache.size).toBe(2);

    await cache.invalidate(repoA.sourceIndexPath);
    expect(cache.size).toBe(1);
    expect(await listCacheFiles(baseDir)).toHaveLength(1);
    expect(
      await cache.lease(
        repoA.sourceIndexPath,
        repoA.sourceLockPath,
        repoA.fingerprint,
      ),
    ).toEqual({ kind: 'miss' });

    const hitB = await cache.lease(
      repoB.sourceIndexPath,
      repoB.sourceLockPath,
      repoB.fingerprint,
    );
    expect(hitB.kind).toBe('hit');
    if (hitB.kind === 'hit') leasedDirs.push(hitB.tempDir);
  });

  it('lazily creates a single cache dir across concurrent stores and removes it on clear()', async () => {
    // Constructor and miss must not create the cache directory.
    expect(
      await listEntriesWithPrefix(baseDir, 'qwen-shadow-index-cache-'),
    ).toEqual([]);

    const fixtures = await Promise.all([
      createCheckoutFixture('conc-1', 's1', 'r1'),
      createCheckoutFixture('conc-2', 's2', 'r2'),
      createCheckoutFixture('conc-3', 's3', 'r3'),
      createCheckoutFixture('conc-4', 's4', 'r4'),
    ]);

    await Promise.all(
      fixtures.map((f) =>
        cache.store(f.sourceIndexPath, f.fingerprint, f.refreshedPath),
      ),
    );

    const cacheDirs = await listEntriesWithPrefix(
      baseDir,
      'qwen-shadow-index-cache-',
    );
    expect(cacheDirs).toHaveLength(1);
    expect(cache.size).toBe(4);
    expect(await listCacheFiles(baseDir)).toHaveLength(4);

    await cache.clear();
    expect(cache.size).toBe(0);
    expect(
      await listEntriesWithPrefix(baseDir, 'qwen-shadow-index-cache-'),
    ).toEqual([]);
  });

  it('treats non-ENOENT lock probe errors conservatively as locked', async () => {
    const fixture = await createCheckoutFixture(
      'repo-lock-eacces',
      'source',
      'refreshed',
    );
    await cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );

    const originalLstat = fs.lstat;
    vi.spyOn(fs, 'lstat').mockImplementation((async (
      target: Parameters<typeof fs.lstat>[0],
      options?: Parameters<typeof fs.lstat>[1],
    ) => {
      if (String(target) === fixture.sourceLockPath) {
        const err = new Error('Permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return originalLstat(target, options as never);
    }) as typeof fs.lstat);

    const leased = await cache.lease(
      fixture.sourceIndexPath,
      fixture.sourceLockPath,
      fixture.fingerprint,
    );
    expect(leased).toEqual({
      kind: 'locked',
      lockPath: fixture.sourceLockPath,
    });
    expect(await listEntriesWithPrefix(baseDir, 'qwen-stash-index-')).toEqual(
      [],
    );
  });

  it('prevents a slower earlier store from clobbering a newer store for the same checkout', async () => {
    const fixture = await createCheckoutFixture(
      'repo-store-race',
      'source-v1',
      'refreshed-v1',
    );
    const refreshedV2 = path.join(repoDir, 'repo-store-race', 'refreshed-v2');
    await fs.writeFile(refreshedV2, 'refreshed-v2');

    let releaseFirstRename!: () => void;
    const firstRenameBlocked = new Promise<void>((resolve) => {
      releaseFirstRename = resolve;
    });
    let firstRenameEntered!: () => void;
    const waitForFirstRename = new Promise<void>((resolve) => {
      firstRenameEntered = resolve;
    });

    const originalRename = fs.rename;
    let renameCount = 0;
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      renameCount += 1;
      if (renameCount === 1) {
        firstRenameEntered();
        await firstRenameBlocked;
      }
      return originalRename(oldPath, newPath);
    });

    const firstStore = cache.store(
      fixture.sourceIndexPath,
      fixture.fingerprint,
      fixture.refreshedPath,
    );
    await waitForFirstRename;

    await fs.writeFile(fixture.sourceIndexPath, 'source-v2-newer');
    const fp2 = await readIndexFingerprint(fixture.sourceIndexPath);
    expect(fp2).not.toBeNull();

    await cache.store(fixture.sourceIndexPath, fp2!, refreshedV2);
    releaseFirstRename();
    await firstStore;

    expect(cache.size).toBe(1);
    expect(await listCacheFiles(baseDir)).toHaveLength(1);

    const leased = await cache.lease(
      fixture.sourceIndexPath,
      fixture.sourceLockPath,
      fp2!,
    );
    expect(leased.kind).toBe('hit');
    if (leased.kind === 'hit') {
      leasedDirs.push(leased.tempDir);
      expect(await fs.readFile(leased.tempIndexPath, 'utf8')).toBe(
        'refreshed-v2',
      );
    }
  });

  it('registers process exit cleanup lazily and once on defaultGitShadowIndexCache', async () => {
    const fixture1 = await createCheckoutFixture('def-1', 's1', 'r1');
    const fixture2 = await createCheckoutFixture('def-2', 's2', 'r2');

    await defaultGitShadowIndexCache.clear();
    const beforeListeners = new Set(process.listeners('exit'));
    const createdDirs: string[] = [];
    const originalMkdtemp = fs.mkdtemp;
    vi.spyOn(fs, 'mkdtemp').mockImplementation(async (prefix, options) => {
      const dir = await originalMkdtemp(prefix, options as never);
      if (String(prefix).includes('qwen-shadow-index-cache-')) {
        createdDirs.push(dir);
      }
      return dir;
    });

    try {
      await defaultGitShadowIndexCache.store(
        fixture1.sourceIndexPath,
        fixture1.fingerprint,
        fixture1.refreshedPath,
      );
      const afterFirst = process
        .listeners('exit')
        .filter((fn) => !beforeListeners.has(fn));
      expect(afterFirst).toHaveLength(1);
      expect(createdDirs).toHaveLength(1);

      await defaultGitShadowIndexCache.store(
        fixture2.sourceIndexPath,
        fixture2.fingerprint,
        fixture2.refreshedPath,
      );
      const afterSecond = process
        .listeners('exit')
        .filter((fn) => !beforeListeners.has(fn));
      expect(afterSecond).toHaveLength(1);
      expect(createdDirs).toHaveLength(1);
      expect(defaultGitShadowIndexCache.size).toBe(2);
      await expect(fs.lstat(createdDirs[0]!)).resolves.toBeDefined();

      // Firing the registered exit handler synchronously removes cache dir & state.
      (afterSecond[0] as () => void)();
      expect(defaultGitShadowIndexCache.size).toBe(0);
      await expect(fs.lstat(createdDirs[0]!)).rejects.toThrow();
    } finally {
      await defaultGitShadowIndexCache.clear();
    }

    const afterClear = process
      .listeners('exit')
      .filter((fn) => !beforeListeners.has(fn));
    expect(afterClear).toHaveLength(0);
  });
});
