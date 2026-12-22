/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as crypto from 'node:crypto';
import nodeFs, { constants as fsConstants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { isNodeError } from '../utils/errors.js';

export const DEFAULT_SHADOW_INDEX_CACHE_MAX_ENTRIES = 16;
const DEFAULT_MAX_INDEX_BYTES = 64 * 1024 * 1024;
const CACHE_DIR_PREFIX = 'qwen-shadow-index-cache-';
const LEASE_DIR_PREFIX = 'qwen-stash-index-';

export interface SourceIndexFingerprint {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

export type ShadowIndexLeaseResult =
  | { kind: 'hit'; tempDir: string; tempIndexPath: string }
  | { kind: 'locked'; lockPath: string }
  | { kind: 'miss' };

export interface GitShadowIndexCacheOptions {
  /** Maximum cached checkouts kept on disk (LRU). Default: 16. */
  maxEntries?: number;
  /** Maximum index size eligible for caching/fingerprinting. Default: 64 MiB. */
  maxIndexBytes?: number;
  /** Base directory for temp dirs. Default: os.tmpdir(). */
  baseDir?: string;
}

export interface ShadowIndexStoreOptions {
  /**
   * When set, only cache the refreshed index if every entry's ctime and mtime
   * second is strictly older than both the capture scan's start second and the
   * refreshed index's own write second. Entries still inside the scan or
   * refresh second (or with future mtimes) stay uncached until a later refresh
   * proves a stable stat baseline.
   */
  requireStableStatBaseline?: {
    oidBytes: number;
    scanStartedAtSeconds: number;
  };
}

interface ShadowIndexEntry {
  readonly fingerprint: SourceIndexFingerprint;
  readonly cachedFilePath: string;
  readonly contentSha256: string;
  readonly mtimeSeconds: number;
  readonly seq: number;
}

function normalizeCacheKey(sourceIndexPath: string): string {
  return path.resolve(sourceIndexPath);
}

function normalizeMaxEntries(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_SHADOW_INDEX_CACHE_MAX_ENTRIES;
  }
  return Math.max(1, Math.floor(value));
}

function normalizeMaxIndexBytes(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) {
    return DEFAULT_MAX_INDEX_BYTES;
  }
  return Math.floor(value);
}

async function isLockPresent(lockPath: string): Promise<boolean> {
  try {
    await fs.lstat(lockPath);
    return true;
  } catch (error) {
    return !(isNodeError(error) && error.code === 'ENOENT');
  }
}

async function removeFileQuietly(filePath: string): Promise<void> {
  try {
    await fs.rm(filePath, { force: true });
  } catch {
    // Best-effort cleanup.
  }
}

async function removeDirQuietly(dirPath: string): Promise<void> {
  try {
    await fs.rm(dirPath, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup.
  }
}

async function copyFilePreferClone(src: string, dest: string): Promise<void> {
  try {
    await fs.copyFile(
      src,
      dest,
      fsConstants.COPYFILE_EXCL | fsConstants.COPYFILE_FICLONE,
    );
  } catch (error) {
    if (
      isNodeError(error) &&
      (error.code === 'EEXIST' || error.code === 'ENOENT')
    ) {
      throw error;
    }
    await fs.copyFile(src, dest, fsConstants.COPYFILE_EXCL);
  }
}

async function sha256File(filePath: string): Promise<string | null> {
  try {
    const content = await fs.readFile(filePath);
    return crypto.createHash('sha256').update(content).digest('hex');
  } catch {
    return null;
  }
}

async function restoreIndexMtimeBaseline(
  filePath: string,
  mtimeSeconds: number,
): Promise<boolean> {
  try {
    // Whole-second granularity is conservative for git's racily-clean check
    // (istate timestamp <= entry mtime second), and copyFile resets mtime.
    await fs.utimes(filePath, mtimeSeconds, mtimeSeconds);
    return true;
  } catch {
    return false;
  }
}

const INDEX_HEADER_BYTES = 12;
const INDEX_FIXED_STATS_BYTES = 40;
const INDEX_EXTENDED_FLAG = 0x4000;
const INDEX_NAME_LENGTH_MASK = 0x0fff;

export interface IndexStatBaseline {
  maxCtimeSeconds: number;
  maxMtimeSeconds: number;
}

/**
 * Scan per-entry stat seconds from a v2/v3/v4 git index buffer. Returns null
 * for unsupported layouts (unknown version/object size, split-index `link`
 * extension) or truncated/malformed data (bad path termination, entry
 * alignment or extension/trailer boundaries, or checksum mismatch) so callers
 * conservatively skip caching.
 */
export function analyzeIndexStatBaseline(
  buffer: Buffer,
  oidBytes: number,
): IndexStatBaseline | null {
  if (
    buffer.length < INDEX_HEADER_BYTES ||
    buffer.toString('latin1', 0, 4) !== 'DIRC' ||
    (oidBytes !== 20 && oidBytes !== 32)
  ) {
    return null;
  }
  const trailerBytes = oidBytes;
  if (buffer.length < INDEX_HEADER_BYTES + trailerBytes) {
    return null;
  }
  const bodyEnd = buffer.length - trailerBytes;
  const version = buffer.readUInt32BE(4);
  if (version < 2 || version > 4) {
    return null;
  }
  const entryCount = buffer.readUInt32BE(8);
  const fixedBytes = INDEX_FIXED_STATS_BYTES + oidBytes + 2;
  let offset = INDEX_HEADER_BYTES;
  let maxCtimeSeconds = 0;
  let maxMtimeSeconds = 0;

  for (let index = 0; index < entryCount; index++) {
    if (offset + fixedBytes > bodyEnd) {
      return null;
    }
    const ctimeSeconds = buffer.readUInt32BE(offset);
    const mtimeSeconds = buffer.readUInt32BE(offset + 8);
    if (ctimeSeconds > maxCtimeSeconds) maxCtimeSeconds = ctimeSeconds;
    if (mtimeSeconds > maxMtimeSeconds) maxMtimeSeconds = mtimeSeconds;
    const flags = buffer.readUInt16BE(offset + fixedBytes - 2);
    const extraFlags = (flags & INDEX_EXTENDED_FLAG) !== 0 ? 2 : 0;
    const pathStart = offset + fixedBytes + extraFlags;
    if (pathStart > bodyEnd) {
      return null;
    }
    if (version === 4) {
      let cursor = pathStart;
      if (cursor >= bodyEnd) return null;
      while ((buffer[cursor]! & 0x80) !== 0) {
        cursor++;
        if (cursor >= bodyEnd) return null;
      }
      cursor++;
      const nameEnd = buffer.indexOf(0, cursor);
      if (nameEnd === -1 || nameEnd >= bodyEnd) return null;
      offset = nameEnd + 1;
    } else {
      let nameLength = flags & INDEX_NAME_LENGTH_MASK;
      if (nameLength === INDEX_NAME_LENGTH_MASK) {
        const nameEnd = buffer.indexOf(0, pathStart);
        if (nameEnd === -1 || nameEnd >= bodyEnd) return null;
        nameLength = nameEnd - pathStart;
        if (nameLength < INDEX_NAME_LENGTH_MASK) return null;
      } else if (
        pathStart + nameLength >= bodyEnd ||
        buffer[pathStart + nameLength] !== 0
      ) {
        return null;
      }
      const nextOffset =
        offset + ((fixedBytes + extraFlags + nameLength + 8) & ~7);
      if (nextOffset > bodyEnd) return null;
      offset = nextOffset;
    }
    if (offset > bodyEnd) return null;
  }

  // Reject split-index files whose entries live in a separate shared index.
  let extOffset = offset;
  while (extOffset + 8 <= bodyEnd) {
    const signature = buffer.toString('latin1', extOffset, extOffset + 4);
    if (!/^[A-Za-z][A-Za-z0-9]{3}$/.test(signature)) break;
    if (signature === 'link') return null;
    const size = buffer.readUInt32BE(extOffset + 4);
    extOffset += 8 + size;
    if (extOffset > bodyEnd) return null;
  }
  if (extOffset !== bodyEnd) {
    return null;
  }

  const checksumAlgorithm = oidBytes === 32 ? 'sha256' : 'sha1';
  const expectedChecksum = crypto
    .createHash(checksumAlgorithm)
    .update(buffer.subarray(0, bodyEnd))
    .digest();
  if (!crypto.timingSafeEqual(expectedChecksum, buffer.subarray(bodyEnd))) {
    return null;
  }

  return { maxCtimeSeconds, maxMtimeSeconds };
}

export async function readIndexFingerprint(
  indexPath: string,
  maxBytes: number = DEFAULT_MAX_INDEX_BYTES,
): Promise<SourceIndexFingerprint | null> {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    return null;
  }
  const maxBytesBigInt = BigInt(Math.floor(maxBytes));
  try {
    const stat = await fs.lstat(indexPath, { bigint: true });
    if (!stat.isFile() || stat.size < 0n || stat.size > maxBytesBigInt) {
      return null;
    }
    return {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
    };
  } catch {
    return null;
  }
}

export function fingerprintEquals(
  a: SourceIndexFingerprint,
  b: SourceIndexFingerprint,
): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

export class GitShadowIndexCache {
  private readonly maxEntries: number;
  private readonly maxIndexBytes: number;
  private readonly baseDir: string;
  private readonly entries = new Map<string, ShadowIndexEntry>();
  private cacheDir: string | null = null;
  private cacheDirPromise: Promise<string> | null = null;
  private fileCounter = 0;
  private generation = 0;
  private exitCleanupRegistered = false;

  private readonly onExitCleanup = (): void => {
    this.exitCleanupRegistered = false;
    const dir = this.cacheDir;
    this.cacheDir = null;
    this.cacheDirPromise = null;
    this.entries.clear();
    if (dir) {
      try {
        nodeFs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup on process exit.
      }
    }
  };

  constructor(options?: GitShadowIndexCacheOptions) {
    this.maxEntries = normalizeMaxEntries(options?.maxEntries);
    this.maxIndexBytes = normalizeMaxIndexBytes(options?.maxIndexBytes);
    this.baseDir = options?.baseDir ?? os.tmpdir();
  }

  get size(): number {
    return this.entries.size;
  }

  hasCachedEntry(sourceIndexPath: string): boolean {
    return this.entries.has(normalizeCacheKey(sourceIndexPath));
  }

  async lease(
    sourceIndexPath: string,
    sourceLockPath: string,
    fingerprint: SourceIndexFingerprint,
  ): Promise<ShadowIndexLeaseResult> {
    const key = normalizeCacheKey(sourceIndexPath);
    const entry = this.entries.get(key);
    if (!entry) {
      return { kind: 'miss' };
    }

    if (!fingerprintEquals(entry.fingerprint, fingerprint)) {
      this.entries.delete(key);
      await removeFileQuietly(entry.cachedFilePath);
      return { kind: 'miss' };
    }

    if (await isLockPresent(sourceLockPath)) {
      return { kind: 'locked', lockPath: sourceLockPath };
    }

    let tempDir: string;
    try {
      tempDir = await fs.mkdtemp(path.join(this.baseDir, LEASE_DIR_PREFIX));
    } catch {
      return { kind: 'miss' };
    }

    const tempIndexPath = path.join(tempDir, 'index');
    try {
      await copyFilePreferClone(entry.cachedFilePath, tempIndexPath);
      if (
        !(await restoreIndexMtimeBaseline(tempIndexPath, entry.mtimeSeconds))
      ) {
        throw new Error('Failed to restore index mtime baseline');
      }
    } catch {
      await removeDirQuietly(tempDir);
      if (this.entries.get(key) === entry) {
        this.entries.delete(key);
        await removeFileQuietly(entry.cachedFilePath);
      }
      return { kind: 'miss' };
    }

    // Re-check lock and source fingerprint after copy to guard against TOCTOU
    // races with a concurrent git writer updating the source index.
    if (await isLockPresent(sourceLockPath)) {
      await removeDirQuietly(tempDir);
      return { kind: 'locked', lockPath: sourceLockPath };
    }

    const currentFingerprint = await readIndexFingerprint(
      sourceIndexPath,
      this.maxIndexBytes,
    );
    if (
      !currentFingerprint ||
      !fingerprintEquals(currentFingerprint, fingerprint)
    ) {
      await removeDirQuietly(tempDir);
      if (this.entries.get(key) === entry) {
        this.entries.delete(key);
        await removeFileQuietly(entry.cachedFilePath);
      }
      return { kind: 'miss' };
    }

    const leasedSha256 = await sha256File(tempIndexPath);
    if (leasedSha256 === null || leasedSha256 !== entry.contentSha256) {
      await removeDirQuietly(tempDir);
      if (this.entries.get(key) === entry) {
        this.entries.delete(key);
        await removeFileQuietly(entry.cachedFilePath);
      }
      return { kind: 'miss' };
    }

    if (this.entries.get(key) === entry) {
      this.entries.delete(key);
      this.entries.set(key, entry);
    }

    return { kind: 'hit', tempDir, tempIndexPath };
  }

  async store(
    sourceIndexPath: string,
    fingerprint: SourceIndexFingerprint,
    refreshedTempIndexPath: string,
    sourceLockPath?: string,
    options?: ShadowIndexStoreOptions,
  ): Promise<void> {
    const startGen = this.generation;
    const seq = ++this.fileCounter;
    const lockPath = sourceLockPath ?? `${sourceIndexPath}.lock`;

    if (await isLockPresent(lockPath)) {
      return;
    }

    const currentFingerprint = await readIndexFingerprint(
      sourceIndexPath,
      this.maxIndexBytes,
    );
    if (
      !currentFingerprint ||
      !fingerprintEquals(currentFingerprint, fingerprint)
    ) {
      return;
    }

    let refreshedStat: nodeFs.BigIntStats;
    try {
      refreshedStat = await fs.lstat(refreshedTempIndexPath, { bigint: true });
    } catch {
      return;
    }
    if (
      !refreshedStat.isFile() ||
      refreshedStat.size < 0n ||
      refreshedStat.size > BigInt(this.maxIndexBytes)
    ) {
      return;
    }

    if (this.generation !== startGen) {
      return;
    }

    let cacheDir: string;
    try {
      cacheDir = await this.ensureCacheDir(startGen);
    } catch {
      return;
    }

    const key = normalizeCacheKey(sourceIndexPath);
    const keyHash = crypto
      .createHash('sha256')
      .update(key)
      .digest('hex')
      .slice(0, 16);
    const refreshedMtimeSeconds = Number(
      refreshedStat.mtimeNs / 1_000_000_000n,
    );
    const stagingPath = path.join(cacheDir, `${keyHash}-${seq}.tmp`);
    const finalPath = path.join(cacheDir, `${keyHash}-${seq}.index`);
    let committed = false;

    try {
      await copyFilePreferClone(refreshedTempIndexPath, stagingPath);
      if (
        !(await restoreIndexMtimeBaseline(stagingPath, refreshedMtimeSeconds))
      ) {
        await removeFileQuietly(stagingPath);
        return;
      }
      let stagingBytes: Buffer;
      try {
        stagingBytes = await fs.readFile(stagingPath);
      } catch {
        await removeFileQuietly(stagingPath);
        return;
      }
      if (options?.requireStableStatBaseline) {
        const { oidBytes, scanStartedAtSeconds } =
          options.requireStableStatBaseline;
        const baseline = analyzeIndexStatBaseline(stagingBytes, oidBytes);
        if (
          !baseline ||
          refreshedMtimeSeconds <= baseline.maxCtimeSeconds ||
          refreshedMtimeSeconds <= baseline.maxMtimeSeconds ||
          scanStartedAtSeconds <= baseline.maxCtimeSeconds ||
          scanStartedAtSeconds <= baseline.maxMtimeSeconds
        ) {
          await removeFileQuietly(stagingPath);
          return;
        }
      }
      const stagingSha256 = crypto
        .createHash('sha256')
        .update(stagingBytes)
        .digest('hex');

      if (this.generation !== startGen || (await isLockPresent(lockPath))) {
        await removeFileQuietly(stagingPath);
        return;
      }

      const postCopyFingerprint = await readIndexFingerprint(
        sourceIndexPath,
        this.maxIndexBytes,
      );
      if (
        !postCopyFingerprint ||
        !fingerprintEquals(postCopyFingerprint, fingerprint)
      ) {
        await removeFileQuietly(stagingPath);
        return;
      }

      // Unique destination filenames keep concurrent readers of a previous
      // cached snapshot safe on all platforms (including Windows) until unlinked.
      await fs.rename(stagingPath, finalPath);

      if (this.generation !== startGen) {
        await removeFileQuietly(finalPath);
        return;
      }

      const previous = this.entries.get(key);
      if (previous && previous.seq > seq) {
        await removeFileQuietly(finalPath);
        return;
      }
      if (previous) {
        this.entries.delete(key);
      }
      this.entries.set(key, {
        fingerprint: {
          dev: fingerprint.dev,
          ino: fingerprint.ino,
          size: fingerprint.size,
          mtimeNs: fingerprint.mtimeNs,
          ctimeNs: fingerprint.ctimeNs,
        },
        cachedFilePath: finalPath,
        contentSha256: stagingSha256,
        mtimeSeconds: refreshedMtimeSeconds,
        seq,
      });
      committed = true;

      const filesToRemove: string[] = [];
      if (previous) {
        filesToRemove.push(previous.cachedFilePath);
      }
      while (this.entries.size > this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        const evicted = this.entries.get(oldestKey);
        this.entries.delete(oldestKey);
        if (evicted) {
          filesToRemove.push(evicted.cachedFilePath);
        }
      }

      for (const filePath of filesToRemove) {
        await removeFileQuietly(filePath);
      }
    } catch (error) {
      if (!committed) {
        await removeFileQuietly(stagingPath);
        await removeFileQuietly(finalPath);
        if (isNodeError(error) && error.code === 'ENOENT') {
          await this.resetCacheDirIfMissing(cacheDir);
        }
      }
    }
  }

  async invalidate(sourceIndexPath: string): Promise<void> {
    const key = normalizeCacheKey(sourceIndexPath);
    const existing = this.entries.get(key);
    if (!existing) {
      return;
    }
    this.entries.delete(key);
    await removeFileQuietly(existing.cachedFilePath);
  }

  async clear(): Promise<void> {
    this.generation += 1;
    const existingDir = this.cacheDir;
    const pendingDirPromise = this.cacheDirPromise;
    this.cacheDir = null;
    this.cacheDirPromise = null;
    this.entries.clear();

    if (this === defaultGitShadowIndexCache) {
      this.exitCleanupRegistered = false;
      process.removeListener('exit', this.onExitCleanup);
    }

    if (pendingDirPromise) {
      try {
        const createdDir = await pendingDirPromise;
        await removeDirQuietly(createdDir);
      } catch {
        // Pending creation already failed or cleaned up its directory.
      }
    }

    if (existingDir) {
      await removeDirQuietly(existingDir);
    }
  }

  private ensureCacheDir(expectedGen: number): Promise<string> {
    if (this.generation !== expectedGen) {
      return Promise.reject(new Error('Shadow index cache cleared'));
    }
    if (this.cacheDir !== null) {
      return Promise.resolve(this.cacheDir);
    }
    if (this.cacheDirPromise === null) {
      const creationGen = expectedGen;
      const promise = fs
        .mkdtemp(path.join(this.baseDir, CACHE_DIR_PREFIX))
        .then(async (dir) => {
          if (this.generation !== creationGen) {
            await removeDirQuietly(dir);
            throw new Error('Shadow index cache cleared');
          }
          this.cacheDir = dir;
          if (this.cacheDirPromise === promise) {
            this.cacheDirPromise = null;
          }
          if (
            this === defaultGitShadowIndexCache &&
            !this.exitCleanupRegistered
          ) {
            this.exitCleanupRegistered = true;
            process.once('exit', this.onExitCleanup);
          }
          return dir;
        })
        .catch((error) => {
          if (this.cacheDirPromise === promise) {
            this.cacheDirPromise = null;
          }
          throw error;
        });
      this.cacheDirPromise = promise;
    }
    return this.cacheDirPromise;
  }

  private async resetCacheDirIfMissing(expectedDir: string): Promise<void> {
    if (this.cacheDir !== expectedDir) {
      return;
    }
    try {
      await fs.lstat(expectedDir);
    } catch (error) {
      if (
        isNodeError(error) &&
        error.code === 'ENOENT' &&
        this.cacheDir === expectedDir
      ) {
        this.cacheDir = null;
      }
    }
  }
}

export const defaultGitShadowIndexCache = new GitShadowIndexCache();
