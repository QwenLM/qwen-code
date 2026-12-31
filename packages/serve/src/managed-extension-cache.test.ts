/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManagedExtensionCache } from './managed-extension-cache.js';

let temporary: string;
beforeEach(async () => {
  temporary = await fs.mkdtemp(
    path.join(os.tmpdir(), 'managed-package-cache-'),
  );
});
afterEach(async () => {
  await fs.rm(temporary, { force: true, recursive: true });
});

async function archive(link = false) {
  const source = path.join(temporary, 'source');
  await fs.mkdir(source);
  await fs.writeFile(
    path.join(source, 'qwen-extension.json'),
    '{"name":"test"}',
  );
  await fs.mkdir(path.join(source, 'skills'));
  await fs.writeFile(path.join(source, 'skills', 'script.sh'), 'echo test');
  if (link) await fs.symlink('/etc/passwd', path.join(source, 'outside'));
  const file = path.join(temporary, 'package.tar.gz');
  await tar.c({ cwd: source, file, gzip: true }, ['.']);
  const bytes = await fs.readFile(file);
  return { bytes, digest: createHash('sha256').update(bytes).digest('hex') };
}

describe('ManagedExtensionCache', () => {
  it('retains full package resources and never replaces another materialization', async () => {
    const { bytes, digest } = await archive();
    const cache = new ManagedExtensionCache(path.join(temporary, 'cache'));
    await cache.upload(digest, Readable.from(bytes));
    const first = await cache.materialize(digest);
    expect(
      await fs.readFile(path.join(first, 'skills/script.sh'), 'utf8'),
    ).toBe('echo test');
    const [concurrentA, concurrentB] = await Promise.all([
      cache.materialize(digest),
      cache.materialize(digest),
    ]);
    expect(concurrentA).not.toBe(concurrentB);
    const second = await cache.materialize(digest);
    expect(second).not.toBe(first);
    expect(
      await fs.readFile(path.join(first, 'skills/script.sh'), 'utf8'),
    ).toBe('echo test');
  });

  it('repairs missing or drifted assets at the identical path only from a verified archive', async () => {
    const { bytes, digest } = await archive();
    const cache = new ManagedExtensionCache(path.join(temporary, 'cache'));
    await cache.upload(digest, Readable.from(bytes));
    const pinned = await cache.materialize(digest);
    await fs.rm(pinned, { recursive: true });
    await cache.restoreMaterialized(digest, pinned);
    await expect(
      cache.verifyMaterialized(digest, pinned),
    ).resolves.toBeUndefined();
    await fs.writeFile(path.join(pinned, 'skills/script.sh'), 'changed');
    await expect(cache.verifyMaterialized(digest, pinned)).rejects.toThrow(
      'drifted',
    );
    await cache.restoreMaterialized(digest, pinned);
    expect(
      await fs.readFile(path.join(pinned, 'skills/script.sh'), 'utf8'),
    ).toBe('echo test');
    const sibling = await cache.materialize(digest);
    await fs.writeFile(path.join(pinned, 'skills/script.sh'), 'changed again');
    await fs.writeFile(
      path.join(cache.directory, `${digest}.tar.gz`),
      'corrupt',
    );
    await expect(cache.restoreMaterialized(digest, pinned)).rejects.toThrow(
      'digest',
    );
    expect(
      await fs.readFile(path.join(pinned, 'skills/script.sh'), 'utf8'),
    ).toBe('changed again');
    await expect(
      cache.verifyMaterialized(digest, sibling),
    ).resolves.toBeUndefined();
    const outside = path.join(temporary, `${digest}-${'a'.repeat(36)}`);
    await fs.mkdir(outside);
    await expect(cache.restoreMaterialized(digest, outside)).rejects.toThrow(
      'scope',
    );
    expect(await fs.stat(outside)).toBeDefined();
  });

  it('rejects corrupt uploads without leaving a cache artifact', async () => {
    const { bytes } = await archive();
    const cachePath = path.join(temporary, 'cache');
    const cache = new ManagedExtensionCache(cachePath);
    await expect(
      cache.upload('0'.repeat(64), Readable.from(bytes)),
    ).rejects.toThrow('digest');
    expect(await fs.readdir(cachePath)).toEqual([]);
  });

  it('rejects links before materializing a directory', async () => {
    const { bytes, digest } = await archive(true);
    const cachePath = path.join(temporary, 'cache');
    const cache = new ManagedExtensionCache(cachePath);
    await expect(cache.upload(digest, Readable.from(bytes))).rejects.toThrow();
    expect(await fs.readdir(cachePath)).toEqual([]);
  });

  it('cleans up an interrupted stream', async () => {
    const cachePath = path.join(temporary, 'cache');
    const cache = new ManagedExtensionCache(cachePath);
    const stream = Readable.from(
      (async function* () {
        yield Buffer.from('partial');
        throw new Error('disconnected');
      })(),
    );
    await expect(cache.upload('0'.repeat(64), stream)).rejects.toThrow(
      'disconnected',
    );
    expect(await fs.readdir(cachePath)).toEqual([]);
  });

  it('probes cached packages and reuses pre-materialized templates while preserving isolation', async () => {
    const { bytes, digest } = await archive();
    const missingDigest = 'a'.repeat(64);
    const cachePath = path.join(temporary, 'cache');
    const cache = new ManagedExtensionCache(cachePath);
    await cache.upload(digest, Readable.from(bytes));

    const reportedTemplates = new Map<string, string>();
    const probed = await cache.probe([digest, missingDigest], {
      prematerialize: true,
      onTemplate: (id, dir) => {
        reportedTemplates.set(id, dir);
      },
    });
    expect(probed).toEqual({
      present: [digest],
      missing: [missingDigest],
    });
    const templateDir = path.join(cachePath, 'materialized', digest);
    expect(reportedTemplates.get(digest)).toBe(templateDir);
    expect((await fs.lstat(templateDir)).isDirectory()).toBe(true);

    // Mutating a materialized session copy must never corrupt the shared template or sibling copies.
    const first = await cache.materialize(digest);
    const second = await cache.materialize(digest);
    expect(first).not.toBe(second);
    await fs.writeFile(path.join(first, 'skills/script.sh'), 'mutated');
    expect(
      await fs.readFile(path.join(templateDir, 'skills/script.sh'), 'utf8'),
    ).toBe('echo test');
    expect(
      await fs.readFile(path.join(second, 'skills/script.sh'), 'utf8'),
    ).toBe('echo test');

    // A fresh cache instance reuses the on-disk pre-materialized template and detects archive corruption.
    const freshCache = new ManagedExtensionCache(cachePath);
    expect(await freshCache.probe([digest])).toEqual({
      present: [digest],
      missing: [],
    });
    const third = await freshCache.materialize(digest);
    expect(
      await fs.readFile(path.join(third, 'skills/script.sh'), 'utf8'),
    ).toBe('echo test');
    await fs.writeFile(path.join(cachePath, `${digest}.tar.gz`), 'corrupt');
    expect(await freshCache.probe([digest])).toEqual({
      present: [],
      missing: [digest],
    });
  });

  it('mounts workspace-scoped immutable snapshots without per-session clones and detects or repairs drift', async () => {
    const { bytes, digest } = await archive();
    const cachePath = path.join(temporary, 'cache');
    const cache = new ManagedExtensionCache(cachePath);
    await cache.upload(digest, Readable.from(bytes));

    const first = await cache.acquireSnapshot(digest);
    const second = await cache.acquireSnapshot(digest);
    const expectedSnapshot = path.join(cachePath, 'materialized', digest);
    expect(first).toBe(expectedSnapshot);
    expect(second).toBe(expectedSnapshot);
    expect(cache.isSharedSnapshot(digest, first)).toBe(true);
    expect(cache.isAnySharedSnapshot(first)).toBe(true);
    expect(cache.isMaterializedPath(digest, first)).toBe(true);

    // No per-session <digest>-<uuid> clone directories should be created.
    const topLevelEntries = await fs.readdir(cachePath);
    expect(
      topLevelEntries.filter((entry) => entry.startsWith(`${digest}-`)),
    ).toEqual([]);

    await expect(
      cache.verifyMaterialized(digest, first),
    ).resolves.toBeUndefined();

    // Tampering on disk while cached in verifiedTemplates is detected and
    // repaired directly by acquireSnapshot without a prior verifyMaterialized call.
    await fs.writeFile(path.join(first, 'skills/script.sh'), 'tampered-direct');
    const directlyRepaired = await cache.acquireSnapshot(digest);
    expect(directlyRepaired).toBe(expectedSnapshot);
    expect(
      await fs.readFile(
        path.join(directlyRepaired, 'skills/script.sh'),
        'utf8',
      ),
    ).toBe('echo test');

    // Tampering on disk fails closed during verification and is repaired by acquireSnapshot/restoreMaterialized.
    await fs.writeFile(path.join(first, 'skills/script.sh'), 'tampered');
    await expect(cache.verifyMaterialized(digest, first)).rejects.toThrow(
      'drifted',
    );
    const repaired = await cache.acquireSnapshot(digest);
    expect(repaired).toBe(expectedSnapshot);
    expect(
      await fs.readFile(path.join(repaired, 'skills/script.sh'), 'utf8'),
    ).toBe('echo test');

    // Missing snapshot is repaired at the exact same path by restoreMaterialized.
    await fs.rm(expectedSnapshot, { recursive: true, force: true });
    await expect(
      cache.verifyMaterialized(digest, expectedSnapshot),
    ).rejects.toThrow();
    await expect(
      cache.restoreMaterialized(digest, expectedSnapshot),
    ).resolves.toBeUndefined();
    expect(
      await fs.readFile(
        path.join(expectedSnapshot, 'skills/script.sh'),
        'utf8',
      ),
    ).toBe('echo test');

    // Corrupting the archive refuses repair without leaving a valid snapshot.
    await fs.writeFile(path.join(expectedSnapshot, 'skills/script.sh'), 'bad');
    await fs.writeFile(path.join(cachePath, `${digest}.tar.gz`), 'corrupt');
    await expect(
      cache.restoreMaterialized(digest, expectedSnapshot),
    ).rejects.toThrow('digest');
  });

  it('preserves existing valid archive inode on redundant upload and replaces corrupt, symlink, directory, or FIFO targets', async () => {
    const { bytes, digest } = await archive();
    const cachePath = path.join(temporary, 'cache');
    const cacheA = new ManagedExtensionCache(cachePath);
    const cacheB = new ManagedExtensionCache(cachePath);
    const target = path.join(cachePath, `${digest}.tar.gz`);

    await cacheA.upload(digest, Readable.from(bytes));
    const before = await fs.lstat(target, { bigint: true });

    // A redundant upload of the same digest must not replace the existing valid inode.
    await cacheB.upload(digest, Readable.from(bytes));
    const after = await fs.lstat(target, { bigint: true });
    expect(after.ino).toBe(before.ino);
    expect(after.ctimeNs).toBe(before.ctimeNs);

    // Concurrent uploads repairing a corrupt archive resolve without ENOENT or .replace-* leftovers.
    await fs.writeFile(target, 'corrupt');
    await Promise.all(
      Array.from({ length: 4 }, () =>
        new ManagedExtensionCache(cachePath).upload(
          digest,
          Readable.from(bytes),
        ),
      ),
    );
    expect(await cacheA.hasArchive(digest)).toBe(true);
    expect(await fs.readdir(cachePath)).toEqual([`${digest}.tar.gz`]);

    // A symlink occupying <digest>.tar.gz is replaced instead of accepted.
    const validCopy = path.join(temporary, 'valid-copy.tar.gz');
    await fs.writeFile(validCopy, bytes);
    await fs.rm(target, { force: true });
    await fs.symlink(validCopy, target);
    await cacheB.upload(digest, Readable.from(bytes));
    expect((await fs.lstat(target)).isSymbolicLink()).toBe(false);
    expect(await cacheA.hasArchive(digest)).toBe(true);
    expect(await fs.readdir(cachePath)).toEqual([`${digest}.tar.gz`]);

    // A directory occupying <digest>.tar.gz is replaced cleanly with no .replace-* leftover.
    await fs.rm(target, { force: true });
    await fs.mkdir(path.join(target, 'nested'), { recursive: true });
    await fs.writeFile(path.join(target, 'nested', 'junk'), 'x');
    await cacheB.upload(digest, Readable.from(bytes));
    expect((await fs.lstat(target)).isFile()).toBe(true);
    expect(await cacheA.hasArchive(digest)).toBe(true);
    expect(await fs.readdir(cachePath)).toEqual([`${digest}.tar.gz`]);

    // A FIFO occupying <digest>.tar.gz is replaced without blocking.
    if (process.platform !== 'win32') {
      await fs.rm(target, { force: true });
      execFileSync('mkfifo', [target]);
      await cacheB.upload(digest, Readable.from(bytes));
      expect((await fs.lstat(target)).isFile()).toBe(true);
      expect(await cacheA.hasArchive(digest)).toBe(true);
    }
  });

  it('falls back to rename when hard links return EPERM while preserving valid existing inodes', async () => {
    const { bytes, digest } = await archive();
    const cachePath = path.join(temporary, 'cache');
    const target = path.join(cachePath, `${digest}.tar.gz`);
    const linkSpy = vi
      .spyOn(fs, 'link')
      .mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
    try {
      const cacheA = new ManagedExtensionCache(cachePath);
      await cacheA.upload(digest, Readable.from(bytes));
      expect(await cacheA.hasArchive(digest)).toBe(true);
      const before = await fs.lstat(target, { bigint: true });

      const cacheB = new ManagedExtensionCache(cachePath);
      await cacheB.upload(digest, Readable.from(bytes));
      const after = await fs.lstat(target, { bigint: true });
      expect(after.ino).toBe(before.ino);
      expect(after.ctimeNs).toBe(before.ctimeNs);
    } finally {
      linkSpy.mockRestore();
    }
  });

  it('serializes directory quarantine so a stale lstat never moves a freshly published archive aside', async () => {
    const { bytes, digest } = await archive();
    const cachePath = path.join(temporary, 'cache');
    const target = path.join(cachePath, `${digest}.tar.gz`);
    await fs.mkdir(path.join(target, 'nested'), { recursive: true });
    await fs.writeFile(path.join(target, 'nested', 'junk'), 'x');

    const origLstat = fs.lstat.bind(fs);
    const origRename = fs.rename.bind(fs);
    let releaseU2!: () => void;
    let u2SawDir!: () => void;
    const u2Paused = new Promise<void>((resolve) => {
      u2SawDir = resolve;
    });
    const waitToReleaseU2 = new Promise<void>((resolve) => {
      releaseU2 = resolve;
    });
    let seenEisdir = false;
    let pausedAfterDirLstat = false;
    let quarantineMoves = 0;
    let publishedOnce = false;
    let readerSawUnavailableAfterPublish = false;
    let renamedAwayAfterPublish = false;
    let publishedIno: bigint | undefined;
    const reader = new ManagedExtensionCache(cachePath);

    const lstatSpy = vi
      .spyOn(fs, 'lstat')
      .mockImplementation(async (p, opts) => {
        const stat = await origLstat(p, opts as never);
        if (
          seenEisdir &&
          !pausedAfterDirLstat &&
          String(p) === target &&
          stat.isDirectory()
        ) {
          pausedAfterDirLstat = true;
          u2SawDir();
          await waitToReleaseU2;
        }
        return stat;
      });

    const renameSpy = vi
      .spyOn(fs, 'rename')
      .mockImplementation(async (oldPath, newPath) => {
        if (String(newPath).includes('.replace-')) {
          quarantineMoves += 1;
          if (publishedOnce && String(oldPath) === target) {
            renamedAwayAfterPublish = true;
          }
        }
        try {
          const result = await origRename(oldPath, newPath);
          if (publishedOnce && String(oldPath) === target) {
            if (!(await reader.hasArchive(digest))) {
              readerSawUnavailableAfterPublish = true;
            }
          }
          if (String(newPath) === target && !publishedOnce) {
            const st = await origLstat(target, { bigint: true });
            if (st.isFile()) {
              publishedOnce = true;
              publishedIno = st.ino;
            }
          }
          return result;
        } catch (error) {
          if (
            String(newPath) === target &&
            (error as NodeJS.ErrnoException).code === 'EISDIR'
          ) {
            seenEisdir = true;
          }
          throw error;
        }
      });

    try {
      const cacheA = new ManagedExtensionCache(cachePath);
      const cacheB = new ManagedExtensionCache(cachePath);
      const u2 = cacheB.upload(digest, Readable.from(bytes));
      await u2Paused;

      // Start U1 concurrently while U2 is paused right after lstat observed the
      // occupying directory. With exclusive lock serialization, U1 waits for U2
      // instead of racing ahead and having its published archive moved aside.
      const u1 = cacheA.upload(digest, Readable.from(bytes));
      await Promise.race([
        u1,
        new Promise((resolve) => setTimeout(resolve, 60)),
      ]);
      releaseU2();
      await Promise.all([u1, u2]);

      const finalStat = await origLstat(target, { bigint: true });
      expect(publishedOnce).toBe(true);
      expect(quarantineMoves).toBe(1);
      expect(renamedAwayAfterPublish).toBe(false);
      expect(readerSawUnavailableAfterPublish).toBe(false);
      expect(finalStat.ino).toBe(publishedIno);
      expect(await reader.hasArchive(digest)).toBe(true);
      expect(await fs.readdir(cachePath)).toEqual([`${digest}.tar.gz`]);
    } finally {
      lstatSpy.mockRestore();
      renameSpy.mockRestore();
    }
  });

  it('reclaims stale or non-file replace locks and enforces the deadline when a lock cannot be removed', async () => {
    const { bytes, digest } = await archive();
    const cachePath = path.join(temporary, 'lock-recovery-cache');
    const target = path.join(cachePath, `${digest}.tar.gz`);
    const lockPath = path.join(cachePath, `.replace-lock-${digest}`);

    // Stale lock (>5s old) is reclaimed and directory target is replaced cleanly.
    await fs.mkdir(path.join(target, 'nested'), { recursive: true });
    await fs.writeFile(lockPath, '');
    const staleDate = new Date(Date.now() - 10_000);
    await fs.utimes(lockPath, staleDate, staleDate);
    const cache = new ManagedExtensionCache(cachePath);
    await cache.upload(digest, Readable.from(bytes));
    expect(await cache.hasArchive(digest)).toBe(true);
    expect(await fs.readdir(cachePath)).toEqual([`${digest}.tar.gz`]);

    // Non-file directory occupying the lock path is reclaimed cleanly.
    await fs.rm(target, { force: true });
    await fs.mkdir(path.join(target, 'nested'), { recursive: true });
    await fs.mkdir(lockPath);
    await cache.upload(digest, Readable.from(bytes));
    expect(await cache.hasArchive(digest)).toBe(true);
    expect(await fs.readdir(cachePath)).toEqual([`${digest}.tar.gz`]);

    // An unremovable stale/non-file lock respects the wait deadline instead of spinning forever.
    await fs.rm(target, { force: true });
    await fs.mkdir(path.join(target, 'nested'), { recursive: true });
    await fs.mkdir(lockPath);
    const origRm = fs.rm.bind(fs);
    let nowMs = 1_000_000;
    let rmFailures = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const rmSpy = vi.spyOn(fs, 'rm').mockImplementation(async (p, opts) => {
      if (String(p) === lockPath) {
        rmFailures += 1;
        if (rmFailures >= 2) nowMs += 11_000;
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      return origRm(p, opts);
    });
    try {
      await expect(cache.upload(digest, Readable.from(bytes))).rejects.toThrow(
        'Timed out waiting for cache archive replacement lock.',
      );
      expect(rmFailures).toBe(2);
    } finally {
      rmSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it('releases the replace lock before recursive quarantine deletion and preserves a reclaimed lock owned by another holder', async () => {
    const { bytes, digest } = await archive();
    const cachePath = path.join(temporary, 'lock-ownership-cache');
    const target = path.join(cachePath, `${digest}.tar.gz`);
    const lockPath = path.join(cachePath, `.replace-lock-${digest}`);
    const cache = new ManagedExtensionCache(cachePath);

    // 1. Lock must already be released when recursive quarantine fs.rm runs.
    await fs.mkdir(path.join(target, 'nested'), { recursive: true });
    await fs.writeFile(path.join(target, 'nested', 'junk'), 'x');
    const origRm = fs.rm.bind(fs);
    let sawQuarantineRm = false;
    let lockExistedDuringQuarantineRm = true;
    const rmSpy = vi.spyOn(fs, 'rm').mockImplementation(async (p, opts) => {
      if (String(p).includes('.replace-') && String(p) !== lockPath) {
        sawQuarantineRm = true;
        lockExistedDuringQuarantineRm = Boolean(
          await fs.lstat(lockPath).catch(() => null),
        );
      }
      return origRm(p, opts);
    });
    try {
      await cache.upload(digest, Readable.from(bytes));
      expect(sawQuarantineRm).toBe(true);
      expect(lockExistedDuringQuarantineRm).toBe(false);
    } finally {
      rmSpy.mockRestore();
    }

    // 2. If another holder reclaims lockPath (new inode) while holder A is paused
    // after lstat, holder A must neither quarantine the newly published archive
    // nor unlink holder B's active lock in its finally block.
    await fs.rm(target, { force: true });
    await fs.mkdir(path.join(target, 'nested'), { recursive: true });
    const origLstat = fs.lstat.bind(fs);
    const origRename = fs.rename.bind(fs);
    let holderASawDir!: () => void;
    let releaseHolderA!: () => void;
    const holderAPaused = new Promise<void>((resolve) => {
      holderASawDir = resolve;
    });
    const waitToReleaseA = new Promise<void>((resolve) => {
      releaseHolderA = resolve;
    });
    let seenEisdir = false;
    let paused = false;
    let quarantineMovesAfterTakeover = 0;

    const lstatSpy = vi
      .spyOn(fs, 'lstat')
      .mockImplementation(async (p, opts) => {
        const stat = await origLstat(p, opts as never);
        if (
          seenEisdir &&
          !paused &&
          String(p) === target &&
          stat.isDirectory()
        ) {
          paused = true;
          holderASawDir();
          await waitToReleaseA;
        }
        return stat;
      });
    const renameSpy = vi
      .spyOn(fs, 'rename')
      .mockImplementation(async (oldPath, newPath) => {
        if (String(newPath).includes('.replace-')) {
          quarantineMovesAfterTakeover += 1;
        }
        try {
          return await origRename(oldPath, newPath);
        } catch (error) {
          if (
            String(newPath) === target &&
            (error as NodeJS.ErrnoException).code === 'EISDIR'
          ) {
            seenEisdir = true;
          }
          throw error;
        }
      });

    try {
      const holderA = cache.upload(digest, Readable.from(bytes));
      await holderAPaused;

      // Simulate holder B reclaiming the lock (even if the filesystem reuses
      // the inode immediately) and publishing valid archive bytes.
      await fs.rm(lockPath, { force: true });
      const bHandle = await fs.open(lockPath, 'wx', 0o600);
      await bHandle.writeFile('holder-b-token', 'utf8');
      const bLockStat = await bHandle.stat({ bigint: true });
      await bHandle.close();
      await fs.rm(target, { recursive: true, force: true });
      await fs.writeFile(target, bytes);
      const publishedStat = await origLstat(target, { bigint: true });

      releaseHolderA();
      await holderA;

      const lockAfterA = await origLstat(lockPath, { bigint: true });
      expect(lockAfterA.dev).toBe(bLockStat.dev);
      expect(lockAfterA.ino).toBe(bLockStat.ino);
      expect(await fs.readFile(lockPath, 'utf8')).toBe('holder-b-token');
      expect(quarantineMovesAfterTakeover).toBe(0);
      expect((await origLstat(target, { bigint: true })).ino).toBe(
        publishedStat.ino,
      );
    } finally {
      lstatSpy.mockRestore();
      renameSpy.mockRestore();
      await fs.rm(lockPath, { force: true }).catch(() => undefined);
    }
  });
});
