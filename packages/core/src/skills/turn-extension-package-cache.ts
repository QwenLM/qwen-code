/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { EXTENSION_GIT_CREDENTIAL_SELECTOR_FILENAME } from '../extension/extension-git-credentials.js';
import {
  EXTENSION_SETTINGS_FILENAME,
  INSTALL_METADATA_FILENAME,
} from '../extension/variables.js';
import { isNodeError } from '../utils/errors.js';

export const DEFAULT_MAX_PACKAGE_BYTES = 512 * 1024 * 1024;
export const DEFAULT_MAX_PACKAGE_ENTRIES = 65_536;
export const DEFAULT_MAX_PACKAGE_DEPTH = 32;
export const DEFAULT_MAX_RETAINED_PACKAGES = 16;

const STREAM_CHUNK_BYTES = 1024 * 1024;
const STALE_STAGING_MS = 60 * 60 * 1000;
const RACY_CLEAN_WINDOW_MS = 50;

// Host-local credentials, store metadata, and git internals never belong in
// shared immutable package snapshots.
const EXCLUDED_PACKAGE_ROOT_ENTRIES = new Set([
  EXTENSION_SETTINGS_FILENAME,
  INSTALL_METADATA_FILENAME,
  EXTENSION_GIT_CREDENTIAL_SELECTOR_FILENAME,
  '.git',
]);

export type PackageFileStamp = {
  dev: number;
  ino: number;
  mode: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
};

export function toPackageFileStamp(stat: PackageFileStamp): PackageFileStamp {
  const { dev, ino, mode, size, mtimeMs, ctimeMs } = stat;
  return { dev, ino, mode, size, mtimeMs, ctimeMs };
}

/**
 * Sentinel error for extension trees that cannot be safely materialized into
 * the shared immutable cache (e.g., symlinks, special files, or size/entry
 * ceiling). Callers may fall back to per-skill flat snapshotting, whereas
 * TOCTOU consistency failures throw a plain Error and must fail closed.
 */
export class UnsupportedExtensionPackageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedExtensionPackageError';
  }
}

export interface SharedExtensionPackage {
  readonly packageDigest: string;
  readonly sourceRoot: string;
  readonly targetRoot: string;
  readonly totalBytes: number;
  readonly files: ReadonlyMap<string, string>;
  readonly disabledCandidateSkillDirs: ReadonlySet<string>;
}

export interface SharedExtensionPackageLease {
  readonly pkg: SharedExtensionPackage;
  readonly cacheHit: boolean;
  release(): Promise<void>;
}

export interface AcquireSharedExtensionPackageOptions {
  readonly cacheDirectory: string;
  readonly signal?: AbortSignal;
  readonly maxPackageBytes?: number;
  readonly maxPackageEntries?: number;
  readonly maxRetainedPackages?: number;
}

interface CachedPackageRecord {
  readonly pkg: SharedExtensionPackage;
  readonly sourceStamps: ReadonlyMap<string, PackageFileStamp>;
  readonly targetFileStamps: ReadonlyMap<string, PackageFileStamp>;
  readonly sealedAtMs: number;
  lastUsedAt: number;
}

interface MaterializeResult {
  readonly record: CachedPackageRecord;
  readonly releasePublishLease: () => Promise<void>;
}

const cachedBySource = new Map<string, CachedPackageRecord>();
const inFlightBySource = new Map<string, Promise<MaterializeResult>>();
const activePackageRefs = new Map<string, number>();

function toPosixRelative(root: string, target: string): string {
  return path.relative(root, target).split(path.sep).join('/');
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isNodeError(error) && error.code === 'EPERM';
  }
}

async function chmodWritableTree(target: string): Promise<void> {
  try {
    const info = await fs.lstat(target);
    if (info.isDirectory()) {
      await fs.chmod(target, 0o700);
      const entries = await fs.readdir(target);
      for (const entry of entries) {
        await chmodWritableTree(path.join(target, entry));
      }
    } else if (info.isFile()) {
      await fs.chmod(target, 0o600);
    }
  } catch {
    // Best-effort cleanup helper.
  }
}

async function removeTree(target: string): Promise<void> {
  try {
    await fs.rm(target, { recursive: true, force: true });
  } catch (error) {
    if (
      isNodeError(error) &&
      (error.code === 'EPERM' || error.code === 'EACCES')
    ) {
      await chmodWritableTree(target);
      await fs.rm(target, { recursive: true, force: true });
      return;
    }
    throw error;
  }
}

async function acquirePackageDirLease(
  cacheRoot: string,
  packageDigest: string,
): Promise<() => Promise<void>> {
  const targetRoot = path.join(cacheRoot, 'packages', packageDigest);
  const leasesDir = path.join(cacheRoot, 'leases');
  await fs.mkdir(leasesDir, { recursive: true, mode: 0o700 });
  const leasePath = path.join(
    leasesDir,
    `${packageDigest}.${process.pid}.${randomUUID()}`,
  );
  activePackageRefs.set(
    targetRoot,
    (activePackageRefs.get(targetRoot) ?? 0) + 1,
  );
  try {
    await fs.writeFile(leasePath, '', { mode: 0o600, flag: 'wx' });
  } catch (error) {
    const next = (activePackageRefs.get(targetRoot) ?? 1) - 1;
    if (next > 0) activePackageRefs.set(targetRoot, next);
    else activePackageRefs.delete(targetRoot);
    throw error;
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    const next = (activePackageRefs.get(targetRoot) ?? 1) - 1;
    if (next > 0) activePackageRefs.set(targetRoot, next);
    else activePackageRefs.delete(targetRoot);
    try {
      await fs.unlink(leasePath);
    } catch (error) {
      if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
    }
  };
}

async function hashFileStreaming(
  source: string,
  expectedInfo: PackageFileStamp,
  signal?: AbortSignal,
): Promise<string | undefined> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(
      source,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return undefined;
  }
  try {
    if (
      !isDeepStrictEqual(toPackageFileStamp(await handle.stat()), expectedInfo)
    ) {
      return undefined;
    }
    const hasher = createHash('sha256');
    const chunkSize = Math.min(STREAM_CHUNK_BYTES, expectedInfo.size + 1);
    const buffer = Buffer.allocUnsafe(Math.max(1, chunkSize));
    let offset = 0;
    for (;;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      offset += bytesRead;
      if (offset > expectedInfo.size) return undefined;
      hasher.update(buffer.subarray(0, bytesRead));
    }
    if (offset !== expectedInfo.size) return undefined;
    hasher.update(String(expectedInfo.mode & 0o100));
    return hasher.digest('hex');
  } finally {
    await handle.close();
  }
}

async function verifySourceAndTargetUnchanged(
  realSourceRoot: string,
  record: CachedPackageRecord,
  signal?: AbortSignal,
): Promise<boolean> {
  let visited = 0;

  async function walkSource(current: string, depth: number): Promise<boolean> {
    signal?.throwIfAborted();
    if (depth > DEFAULT_MAX_PACKAGE_DEPTH) return false;
    const expected = record.sourceStamps.get(current);
    if (!expected) return false;
    let info: PackageFileStamp & {
      isDirectory(): boolean;
      isFile(): boolean;
      isSymbolicLink(): boolean;
    };
    try {
      info = await fs.lstat(current);
    } catch {
      return false;
    }
    if (info.isSymbolicLink()) return false;
    if (!isDeepStrictEqual(toPackageFileStamp(info), expected)) return false;
    visited++;
    if (!info.isDirectory()) {
      if (!info.isFile()) return false;
      // Guard against coarse filesystem timestamp ticks (same-tick overwrites
      // with identical byte length, analogous to git's racy-clean check).
      if (
        info.ctimeMs >= record.sealedAtMs - RACY_CLEAN_WINDOW_MS ||
        info.mtimeMs >= record.sealedAtMs - RACY_CLEAN_WINDOW_MS
      ) {
        const relPosix = toPosixRelative(realSourceRoot, current);
        const expectedHash = record.pkg.files.get(relPosix);
        if (expectedHash === undefined) return false;
        const actualHash = await hashFileStreaming(current, expected, signal);
        if (actualHash !== expectedHash) return false;
      }
      return true;
    }
    let dir;
    try {
      dir = await fs.opendir(current);
    } catch {
      return false;
    }
    for await (const child of dir) {
      if (depth === 0 && EXCLUDED_PACKAGE_ROOT_ENTRIES.has(child.name)) {
        continue;
      }
      if (!(await walkSource(path.join(current, child.name), depth + 1))) {
        return false;
      }
    }
    return true;
  }

  if (!(await walkSource(realSourceRoot, 0))) return false;
  if (visited !== record.sourceStamps.size) return false;

  try {
    const rootInfo = await fs.lstat(record.pkg.targetRoot);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return false;
  } catch {
    return false;
  }

  for (const [relPosix, expected] of record.targetFileStamps) {
    signal?.throwIfAborted();
    const targetPath = path.join(record.pkg.targetRoot, ...relPosix.split('/'));
    try {
      const info = await fs.lstat(targetPath);
      if (
        !info.isFile() ||
        info.isSymbolicLink() ||
        !isDeepStrictEqual(toPackageFileStamp(info), expected)
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function collectCandidateSkillDirs(
  targetRoot: string,
  files: ReadonlyMap<string, string>,
): ReadonlySet<string> {
  const dirs = new Set<string>();
  for (const relPosix of files.keys()) {
    if (relPosix.endsWith('/')) continue;
    const segments = relPosix.split('/');
    if (
      segments.length >= 3 &&
      segments[0] === 'skills' &&
      segments[segments.length - 1]!.toLowerCase() === 'skill.md'
    ) {
      dirs.add(path.join(targetRoot, ...segments.slice(0, -1)));
    }
  }
  return dirs;
}

async function copyFileStreaming(
  source: string,
  target: string,
  expectedInfo: PackageFileStamp,
  signal?: AbortSignal,
): Promise<{ hash: string; targetStamp: PackageFileStamp }> {
  const sourceHandle = await fs.open(
    source,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  );
  try {
    if (
      !isDeepStrictEqual(
        toPackageFileStamp(await sourceHandle.stat()),
        expectedInfo,
      )
    ) {
      throw new Error('Skill files changed while preparing the turn snapshot');
    }
    const targetHandle = await fs.open(
      target,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600 | (expectedInfo.mode & 0o100),
    );
    const hasher = createHash('sha256');
    let offset = 0;
    try {
      const chunkSize = Math.min(STREAM_CHUNK_BYTES, expectedInfo.size + 1);
      const buffer = Buffer.allocUnsafe(Math.max(1, chunkSize));
      for (;;) {
        signal?.throwIfAborted();
        const { bytesRead } = await sourceHandle.read(
          buffer,
          0,
          buffer.length,
          null,
        );
        if (!bytesRead) break;
        offset += bytesRead;
        if (offset > expectedInfo.size) {
          throw new Error(
            'Skill files changed while preparing the turn snapshot',
          );
        }
        const slice = buffer.subarray(0, bytesRead);
        hasher.update(slice);
        let written = 0;
        while (written < slice.length) {
          const result = await targetHandle.write(
            slice,
            written,
            slice.length - written,
          );
          written += result.bytesWritten;
        }
      }
      if (offset !== expectedInfo.size) {
        throw new Error(
          'Skill files changed while preparing the turn snapshot',
        );
      }
    } finally {
      await targetHandle.close();
    }
    await fs.chmod(target, 0o400 | (expectedInfo.mode & 0o100));
    hasher.update(String(expectedInfo.mode & 0o100));
    const targetStamp = toPackageFileStamp(await fs.lstat(target));
    return { hash: hasher.digest('hex'), targetStamp };
  } finally {
    await sourceHandle.close();
  }
}

async function verifyExistingPublishedPackage(
  finalDir: string,
  files: ReadonlyMap<string, string>,
  signal?: AbortSignal,
): Promise<Map<string, PackageFileStamp> | undefined> {
  try {
    const rootInfo = await fs.lstat(finalDir);
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return undefined;
  } catch {
    return undefined;
  }
  const stamps = new Map<string, PackageFileStamp>();
  for (const relPosix of files.keys()) {
    signal?.throwIfAborted();
    if (relPosix.endsWith('/')) {
      const trimmed = relPosix.slice(0, -1);
      const dirPath = trimmed
        ? path.join(finalDir, ...trimmed.split('/'))
        : finalDir;
      try {
        const info = await fs.lstat(dirPath);
        if (!info.isDirectory() || info.isSymbolicLink()) return undefined;
      } catch {
        return undefined;
      }
      continue;
    }
    const targetPath = path.join(finalDir, ...relPosix.split('/'));
    try {
      const info = await fs.lstat(targetPath);
      if (!info.isFile() || info.isSymbolicLink()) return undefined;
      const stamp = toPackageFileStamp(info);
      const expectedHash = files.get(relPosix);
      if (
        expectedHash === undefined ||
        (await hashFileStreaming(targetPath, stamp, signal)) !== expectedHash
      ) {
        return undefined;
      }
      stamps.set(relPosix, stamp);
    } catch {
      return undefined;
    }
  }
  return stamps;
}

async function pruneUnreferencedPackages(
  cacheRoot: string,
  maxRetainedPackages: number,
  keepDigest: string,
): Promise<void> {
  const packagesDir = path.join(cacheRoot, 'packages');
  const leasesDir = path.join(cacheRoot, 'leases');
  const leasedDigests = new Set<string>([keepDigest]);

  try {
    const leaseFiles = await fs.readdir(leasesDir);
    for (const name of leaseFiles) {
      const parts = name.split('.');
      if (parts.length < 3) continue;
      const digest = parts[0]!;
      const pid = Number(parts[1]);
      if (pid === process.pid || isProcessAlive(pid)) {
        leasedDigests.add(digest);
      } else {
        await fs.unlink(path.join(leasesDir, name)).catch(() => {});
      }
    }
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'ENOENT') return;
  }

  let packageNames: string[];
  try {
    packageNames = await fs.readdir(packagesDir);
  } catch {
    return;
  }

  const candidates: Array<{
    digest: string;
    fullPath: string;
    mtimeMs: number;
  }> = [];
  for (const digest of packageNames) {
    const fullPath = path.join(packagesDir, digest);
    if (leasedDigests.has(digest) || (activePackageRefs.get(fullPath) ?? 0) > 0)
      continue;
    try {
      const info = await fs.lstat(fullPath);
      candidates.push({ digest, fullPath, mtimeMs: info.mtimeMs });
    } catch {
      // Ignore entries deleted concurrently.
    }
  }

  const totalCount = packageNames.length;
  const toEvict = totalCount - maxRetainedPackages;
  if (toEvict > 0) {
    candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const candidate of candidates.slice(0, toEvict)) {
      if ((activePackageRefs.get(candidate.fullPath) ?? 0) > 0) continue;
      for (const [key, record] of cachedBySource) {
        if (record.pkg.targetRoot === candidate.fullPath) {
          cachedBySource.delete(key);
        }
      }
      await removeTree(candidate.fullPath).catch(() => {});
    }
  }

  // Reclaim orphaned staging directories left by crashed processes.
  try {
    const rootEntries = await fs.readdir(cacheRoot);
    const now = Date.now();
    for (const name of rootEntries) {
      if (!name.startsWith('staging-')) continue;
      const fullPath = path.join(cacheRoot, name);
      const info = await fs.lstat(fullPath).catch(() => undefined);
      if (info && now - info.mtimeMs > STALE_STAGING_MS) {
        await removeTree(fullPath).catch(() => {});
      }
    }
  } catch {
    // Best-effort cleanup.
  }
}

async function materializePackage(
  realSourceRoot: string,
  cacheRoot: string,
  maxPackageBytes: number,
  maxPackageEntries: number,
  signal?: AbortSignal,
): Promise<MaterializeResult> {
  const packagesDir = path.join(cacheRoot, 'packages');
  await fs.mkdir(packagesDir, { recursive: true, mode: 0o700 });
  const stagingDir = await fs.mkdtemp(path.join(cacheRoot, 'staging-'));
  const sourceStamps = new Map<string, PackageFileStamp>();
  const targetFileStamps = new Map<string, PackageFileStamp>();
  const files = new Map<string, string>();
  let entries = 0;
  let totalBytes = 0;

  async function copyPackageTree(
    source: string,
    target: string,
    depth: number,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (++entries > maxPackageEntries || depth > DEFAULT_MAX_PACKAGE_DEPTH) {
      throw new UnsupportedExtensionPackageError(
        'Turn extension package exceeds its file limit',
      );
    }
    const info = await fs.lstat(source);
    if (info.isSymbolicLink() || (await fs.realpath(source)) !== source) {
      throw new UnsupportedExtensionPackageError(
        'Turn extension package cannot follow links',
      );
    }
    const stamp = toPackageFileStamp(info);
    sourceStamps.set(source, stamp);
    if (info.isDirectory()) {
      if (depth > 0) {
        await fs.mkdir(target, { mode: 0o700 });
      }
      const dir = await fs.opendir(source);
      let empty = true;
      for await (const child of dir) {
        if (depth === 0 && EXCLUDED_PACKAGE_ROOT_ENTRIES.has(child.name)) {
          continue;
        }
        empty = false;
        await copyPackageTree(
          path.join(source, child.name),
          path.join(target, child.name),
          depth + 1,
        );
      }
      if (empty && depth > 0) {
        files.set(`${toPosixRelative(realSourceRoot, source)}/`, '');
      }
      return;
    }
    if (!info.isFile()) {
      throw new UnsupportedExtensionPackageError(
        'Turn extension package requires regular files and directories',
      );
    }
    if (info.size > maxPackageBytes - totalBytes) {
      throw new UnsupportedExtensionPackageError(
        'Turn extension package exceeds its byte limit',
      );
    }
    const relPosix = toPosixRelative(realSourceRoot, source);
    const { hash, targetStamp } = await copyFileStreaming(
      source,
      target,
      stamp,
      signal,
    );
    totalBytes += info.size;
    files.set(relPosix, hash);
    targetFileStamps.set(relPosix, targetStamp);
  }

  let moved = false;
  try {
    await copyPackageTree(realSourceRoot, stagingDir, 0);
    for (const [source, expected] of sourceStamps) {
      signal?.throwIfAborted();
      if (
        !isDeepStrictEqual(toPackageFileStamp(await fs.lstat(source)), expected)
      ) {
        throw new Error(
          'Skill files changed while preparing the turn snapshot',
        );
      }
    }
    const packageDigest = createHash('sha256')
      .update(
        JSON.stringify(
          [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        ),
      )
      .digest('hex');
    const finalDir = path.join(packagesDir, packageDigest);
    // Hold a transient lease during publication until the primary caller takes
    // over its turn lease so concurrent eviction cannot delete `finalDir`.
    const releasePublishLease = await acquirePackageDirLease(
      cacheRoot,
      packageDigest,
    );
    try {
      let publishedFileStamps = targetFileStamps;
      try {
        await fs.rename(stagingDir, finalDir);
        moved = true;
      } catch (error) {
        if (
          !isNodeError(error) ||
          !['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code ?? '')
        ) {
          throw error;
        }
        const existingStamps = await verifyExistingPublishedPackage(
          finalDir,
          files,
          signal,
        );
        if (!existingStamps) throw error;
        publishedFileStamps = existingStamps;
      }
      const pkg: SharedExtensionPackage = {
        packageDigest,
        sourceRoot: realSourceRoot,
        targetRoot: finalDir,
        totalBytes,
        files,
        disabledCandidateSkillDirs: collectCandidateSkillDirs(finalDir, files),
      };
      const now = Date.now();
      return {
        record: {
          pkg,
          sourceStamps,
          targetFileStamps: publishedFileStamps,
          sealedAtMs: now,
          lastUsedAt: now,
        },
        releasePublishLease,
      };
    } catch (error) {
      await releasePublishLease().catch(() => {});
      throw error;
    }
  } finally {
    if (!moved) {
      await removeTree(stagingDir).catch(() => {});
    }
  }
}

/**
 * Acquires a shared, read-only immutable snapshot of a managed extension
 * package keyed by its verified content digest. Concurrent turns on the same
 * unchanged installation share the cached files without copying the package per
 * turn, while direct writes to the live installation cannot mutate active turns.
 */
export async function acquireSharedExtensionPackage(
  packageRoot: string,
  options: AcquireSharedExtensionPackageOptions,
): Promise<SharedExtensionPackageLease> {
  const {
    cacheDirectory,
    signal,
    maxPackageBytes = DEFAULT_MAX_PACKAGE_BYTES,
    maxPackageEntries = DEFAULT_MAX_PACKAGE_ENTRIES,
    maxRetainedPackages = DEFAULT_MAX_RETAINED_PACKAGES,
  } = options;
  signal?.throwIfAborted();
  await fs.mkdir(cacheDirectory, { recursive: true, mode: 0o700 });
  const cacheRoot = await fs.realpath(cacheDirectory);
  const realSourceRoot = await fs.realpath(packageRoot);
  const cacheKey = `${cacheRoot}\0${realSourceRoot}`;

  const cached = cachedBySource.get(cacheKey);
  if (cached) {
    const release = await acquirePackageDirLease(
      cacheRoot,
      cached.pkg.packageDigest,
    );
    try {
      if (
        await verifySourceAndTargetUnchanged(realSourceRoot, cached, signal)
      ) {
        cached.lastUsedAt = Date.now();
        return { pkg: cached.pkg, cacheHit: true, release };
      }
    } catch (error) {
      await release();
      throw error;
    }
    await release();
    if (cachedBySource.get(cacheKey) === cached) {
      cachedBySource.delete(cacheKey);
    }
  }

  const inFlightKey = `${cacheKey}\0${maxPackageBytes}\0${maxPackageEntries}`;
  let pending = signal ? undefined : inFlightBySource.get(inFlightKey);
  const joinedExisting = pending !== undefined;
  if (!pending) {
    pending = materializePackage(
      realSourceRoot,
      cacheRoot,
      maxPackageBytes,
      maxPackageEntries,
      signal,
    );
    if (!signal) {
      inFlightBySource.set(inFlightKey, pending);
      void pending
        .finally(() => {
          if (inFlightBySource.get(inFlightKey) === pending) {
            inFlightBySource.delete(inFlightKey);
          }
        })
        .catch(() => {});
    }
  }

  const { record, releasePublishLease } = await pending;
  let release: (() => Promise<void>) | undefined;
  try {
    signal?.throwIfAborted();
    cachedBySource.set(cacheKey, record);
    release = await acquirePackageDirLease(cacheRoot, record.pkg.packageDigest);
  } finally {
    if (!joinedExisting) {
      await releasePublishLease().catch(() => {});
    }
  }
  if (!joinedExisting) {
    await pruneUnreferencedPackages(
      cacheRoot,
      maxRetainedPackages,
      record.pkg.packageDigest,
    ).catch(() => {});
  }
  return { pkg: record.pkg, cacheHit: joinedExisting, release };
}
