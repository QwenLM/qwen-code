/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  constants as fsConstants,
  createReadStream,
  createWriteStream,
  promises as fs,
  type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as tar from 'tar';
import {
  MAX_ARCHIVE_ENTRIES,
  MAX_ARCHIVE_EXPANDED_BYTES,
  MAX_ARCHIVE_PATH_BYTES,
} from '@qwen-code/qwen-code-core/extension/archive-safety.js';
import { openNoFollowRegularFileForRead } from './no-follow-open.js';

export const MANAGED_EXTENSION_ARCHIVE_MAX_BYTES = 100 * 1024 * 1024;
const DIGEST = /^[0-9a-f]{64}$/u;
const MATERIALIZED_DIR = 'materialized';
const PROBE_CONCURRENCY = 6;
const CLONE_CONCURRENCY = 16;

export interface ManagedExtensionCacheScope {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly workspaceGeneration: string;
}

export function resolveManagedExtensionConfigurationDirectory(
  cacheRoot: string,
  scope: ManagedExtensionCacheScope,
): string {
  return path.join(
    cacheRoot,
    createHash('sha256')
      .update(
        `${scope.tenantId}\0${scope.workspaceId}\0${scope.workspaceGeneration}`,
      )
      .digest('hex'),
  );
}

/** Holds which packages each Session has prepared and activated. */
export function resolveManagedExtensionInstallationsDirectory(
  configurationDirectory: string,
): string {
  return path.join(configurationDirectory, 'sessions');
}

export function resolveManagedExtensionPackagesDirectory(
  configurationDirectory: string,
): string {
  return path.join(configurationDirectory, 'packages');
}

export function resolveManagedExtensionPackagesCacheDir(
  cacheRoot: string,
  scope: ManagedExtensionCacheScope,
): string {
  return resolveManagedExtensionPackagesDirectory(
    resolveManagedExtensionConfigurationDirectory(cacheRoot, scope),
  );
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (next < items.length) {
        const index = next++;
        await worker(items[index]!);
      }
    }),
  );
}

interface ArchiveFingerprint {
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly ino: bigint;
}

interface VerifiedTemplate {
  readonly dir: string;
  readonly integrity: string;
  readonly archive: ArchiveFingerprint;
}

function sameFingerprint(
  a: ArchiveFingerprint | undefined,
  b: ArchiveFingerprint,
): boolean {
  return (
    a !== undefined &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.ino === b.ino
  );
}

interface VerifiedMaterialized {
  readonly integrity: string;
  readonly statDigest: string;
}

const MAX_VERIFIED_ARCHIVES = 512;
const MAX_VERIFIED_TEMPLATES = 256;
const MAX_VERIFIED_MATERIALIZED = 512;
const RACY_STAT_WINDOW_NS = 100_000_000n;

function setLru<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export class ManagedExtensionCache {
  private readonly verifiedArchives = new Map<string, ArchiveFingerprint>();
  private readonly verifiedTemplates = new Map<string, VerifiedTemplate>();
  private readonly verifiedMaterialized = new Map<
    string,
    VerifiedMaterialized
  >();
  private readonly templateInFlight = new Map<
    string,
    Promise<VerifiedTemplate>
  >();

  constructor(readonly directory: string) {
    if (!path.isAbsolute(directory)) throw new Error('Invalid package cache.');
  }

  async upload(digest: string, source: Readable): Promise<void> {
    this.assertDigest(digest);
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(this.directory, `.upload-${randomUUID()}`);
    const hash = createHash('sha256');
    let bytes = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.byteLength;
        if (bytes > MANAGED_EXTENSION_ARCHIVE_MAX_BYTES) {
          callback(new Error('Package archive exceeds its size limit.'));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    try {
      await pipeline(
        source,
        limit,
        createWriteStream(temporary, { flags: 'wx', mode: 0o600 }),
      );
      if (hash.digest('hex') !== digest)
        throw new Error('Package archive digest mismatch.');
      await this.validateArchive(temporary);
      const target = this.archivePath(digest);
      await this.publishArchive(temporary, target, digest);
      const fp = await this.statArchive(target);
      if (fp) setLru(this.verifiedArchives, digest, fp, MAX_VERIFIED_ARCHIVES);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  private async publishArchive(
    temporary: string,
    target: string,
    digest: string,
  ): Promise<void> {
    let existingTarget = false;
    try {
      await fs.link(temporary, target);
      // Unlink the staging hard link before returning so nlink settles to 1
      // and ctime is stable before statArchive snapshots the fingerprint.
      await fs.rm(temporary, { force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        code === 'EPERM' ||
        code === 'EXDEV' ||
        code === 'ENOTSUP' ||
        code === 'ENOSYS'
      ) {
        // Filesystems without hard links still check whether target already
        // holds a valid regular archive before replacing it.
        const existing = await fs.lstat(target).catch(() => null);
        if (!existing) {
          await fs.rename(temporary, target);
          return;
        }
        existingTarget = true;
      } else if (code === 'EEXIST') {
        existingTarget = true;
      } else {
        throw error;
      }
    }
    if (existingTarget) {
      const fp = await this.statArchive(target);
      if (fp && sameFingerprint(this.verifiedArchives.get(digest), fp)) {
        return;
      }
      try {
        await this.hashAndValidateArchive(target, digest);
        return;
      } catch {
        // Existing entry is corrupt, non-regular, or unreadable; replace it.
      }
    }
    try {
      await fs.rename(temporary, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        code !== 'EISDIR' &&
        code !== 'ENOTEMPTY' &&
        code !== 'EEXIST' &&
        code !== 'EPERM'
      ) {
        throw error;
      }
    }
    // Target may be an occupying directory (POSIX rename refuses file-over-dir).
    // Serialize the directory-quarantine fallback with an exclusive lock file
    // so a stale lstat decision can never move a freshly published archive
    // aside or expose a transient ENOENT gap to concurrent readers.
    const lockPath = path.join(this.directory, `.replace-lock-${digest}`);
    const lock = await this.acquireReplaceLock(lockPath);
    let quarantine: string | undefined;
    let published = false;
    try {
      try {
        const currentStat = await fs.lstat(target).catch(() => null);
        if (!currentStat?.isDirectory()) {
          if (currentStat?.isFile()) {
            try {
              await this.hashAndValidateArchive(target, digest);
              return;
            } catch {
              // Existing non-directory target is corrupt; replace atomically.
            }
          }
          await fs.rename(temporary, target);
          published = true;
          return;
        }
        if (!(await lock.isOwned())) {
          await this.hashAndValidateArchive(target, digest);
          return;
        }
        const quarantinePath = path.join(
          this.directory,
          `.replace-${randomUUID()}`,
        );
        try {
          await fs.rename(target, quarantinePath);
          quarantine = quarantinePath;
        } catch (renameError) {
          if ((renameError as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw renameError;
          }
        }
        await fs.rename(temporary, target);
        published = true;
      } finally {
        await lock.release();
      }
    } finally {
      if (quarantine) {
        const qStat = await fs.lstat(quarantine).catch(() => null);
        if (published || qStat?.isDirectory()) {
          await fs
            .rm(quarantine, { recursive: true, force: true })
            .catch(() => undefined);
        } else {
          await fs.link(quarantine, target).catch(() => undefined);
          await fs.rm(quarantine, { force: true }).catch(() => undefined);
        }
      }
    }
  }

  private async acquireReplaceLock(lockPath: string): Promise<{
    isOwned: () => Promise<boolean>;
    release: () => Promise<void>;
  }> {
    const staleMs = 5_000;
    const deadline = Date.now() + 10_000;
    while (true) {
      try {
        const token = randomUUID();
        const handle = await fs.open(lockPath, 'wx', 0o600);
        let dev: bigint;
        let ino: bigint;
        try {
          await handle.writeFile(token, 'utf8');
          ({ dev, ino } = await handle.stat({ bigint: true }));
        } catch (statError) {
          await handle.close().catch(() => undefined);
          await fs.rm(lockPath, { force: true }).catch(() => undefined);
          throw statError;
        }
        await handle.close();
        const isOwned = async (): Promise<boolean> => {
          const current = await fs
            .lstat(lockPath, { bigint: true })
            .catch(() => null);
          if (
            !current ||
            !current.isFile() ||
            current.dev !== dev ||
            current.ino !== ino
          ) {
            return false;
          }
          const content = await fs.readFile(lockPath, 'utf8').catch(() => null);
          return content === token;
        };
        const release = async (): Promise<void> => {
          if (await isOwned()) {
            await fs.rm(lockPath, { force: true }).catch(() => undefined);
          }
        };
        return { isOwned, release };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error;
        }
        const stat = await fs.lstat(lockPath).catch(() => null);
        if (stat && (!stat.isFile() || Date.now() - stat.mtimeMs > staleMs)) {
          const removed = await fs
            .rm(lockPath, { recursive: true, force: true })
            .then(
              () => true,
              () => false,
            );
          if (removed && Date.now() < deadline) {
            continue;
          }
        }
        if (Date.now() >= deadline) {
          throw new Error(
            'Timed out waiting for cache archive replacement lock.',
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }

  async hasArchive(digest: string): Promise<boolean> {
    if (!DIGEST.test(digest)) return false;
    try {
      await this.verifyArchiveFile(digest);
      return true;
    } catch {
      return false;
    }
  }

  async probe(
    digests: readonly string[],
    options: {
      readonly prematerialize?: boolean;
      readonly onTemplate?: (digest: string, templateDir: string) => void;
    } = {},
  ): Promise<{ present: string[]; missing: string[] }> {
    const unique = [...new Set(digests)];
    const present: string[] = [];
    const missing: string[] = [];
    await runWithConcurrency(unique, PROBE_CONCURRENCY, async (digest) => {
      if (await this.hasArchive(digest)) {
        if (options.prematerialize) {
          try {
            const template = await this.ensureTemplate(digest);
            options.onTemplate?.(digest, template.dir);
          } catch {
            missing.push(digest);
            return;
          }
        }
        present.push(digest);
      } else {
        missing.push(digest);
      }
    });
    present.sort();
    missing.sort();
    return { present, missing };
  }

  snapshotPath(digest: string): string {
    this.assertDigest(digest);
    return path.join(this.directory, MATERIALIZED_DIR, digest);
  }

  isSharedSnapshot(digest: string, directory: string): boolean {
    if (!DIGEST.test(digest)) return false;
    return directory === path.join(this.directory, MATERIALIZED_DIR, digest);
  }

  isAnySharedSnapshot(directory: string): boolean {
    return (
      path.dirname(directory) === path.join(this.directory, MATERIALIZED_DIR) &&
      DIGEST.test(path.basename(directory))
    );
  }

  isMaterializedPath(digest: string, directory: string): boolean {
    if (!DIGEST.test(digest)) return false;
    return (
      this.isSharedSnapshot(digest, directory) ||
      (path.dirname(directory) === this.directory &&
        new RegExp(`^${digest}-[0-9a-f-]{36}$`, 'u').test(
          path.basename(directory),
        ))
    );
  }

  async prematerialize(digest: string): Promise<string> {
    this.assertDigest(digest);
    const template = await this.ensureTemplate(digest);
    return template.dir;
  }

  async acquireSnapshot(digest: string): Promise<string> {
    this.assertDigest(digest);
    const template = await this.ensureTemplate(digest);
    return template.dir;
  }

  materialize(digest: string): Promise<string> {
    this.assertDigest(digest);
    return this.extract(digest);
  }

  private async extract(digest: string): Promise<string> {
    const template = await this.ensureTemplate(digest);
    // Each materialization has its own directory: a caller never replaces a
    // directory another Session has pinned. Cloning from the verified template
    // avoids redundant gzip decompression and treeDigest hashing per Session.
    const destination = path.join(this.directory, `${digest}-${randomUUID()}`);
    await fs.mkdir(destination, { mode: 0o700 });
    try {
      await this.cloneDirectory(template.dir, destination);
      await fs.writeFile(`${destination}.integrity`, template.integrity, {
        mode: 0o600,
        flag: 'wx',
      });
      return destination;
    } catch (error) {
      await fs.rm(destination, { recursive: true, force: true });
      await fs.rm(`${destination}.integrity`, { force: true });
      throw error;
    }
  }

  private async ensureTemplate(digest: string): Promise<VerifiedTemplate> {
    const archiveFp = await this.verifyArchiveFile(digest);
    const cached = this.verifiedTemplates.get(digest);
    if (cached && sameFingerprint(cached.archive, archiveFp)) {
      try {
        await this.verifyMaterialized(digest, cached.dir);
        setLru(this.verifiedTemplates, digest, cached, MAX_VERIFIED_TEMPLATES);
        return cached;
      } catch {
        // Template vanished or drifted on disk; rebuild below.
      }
      this.verifiedTemplates.delete(digest);
      this.verifiedMaterialized.delete(cached.dir);
    }
    const existing = this.templateInFlight.get(digest);
    if (existing) {
      const resolved = await existing;
      if (sameFingerprint(resolved.archive, archiveFp)) return resolved;
    }
    const promise = this.buildOrLoadTemplate(digest, archiveFp);
    this.templateInFlight.set(digest, promise);
    try {
      const resolved = await promise;
      setLru(this.verifiedTemplates, digest, resolved, MAX_VERIFIED_TEMPLATES);
      return resolved;
    } finally {
      if (this.templateInFlight.get(digest) === promise) {
        this.templateInFlight.delete(digest);
      }
    }
  }

  private async buildOrLoadTemplate(
    digest: string,
    archiveFp: ArchiveFingerprint,
  ): Promise<VerifiedTemplate> {
    const templateRoot = path.join(this.directory, MATERIALIZED_DIR);
    await fs.mkdir(templateRoot, { recursive: true, mode: 0o700 });
    const templateDir = path.join(templateRoot, digest);
    const integrityPath = `${templateDir}.integrity`;
    // Reuse a pre-materialized directory on disk (e.g. from container prewarm or
    // prior Worker process) after verifying its treeDigest once per process.
    try {
      const stat = await fs.lstat(templateDir);
      if (stat.isDirectory()) {
        const expected = (await fs.readFile(integrityPath, 'utf8')).trim();
        if (expected && (await this.treeDigest(templateDir)) === expected) {
          await this.seedVerifiedMaterialized(templateDir, expected);
          return { dir: templateDir, integrity: expected, archive: archiveFp };
        }
      }
    } catch {
      // Fall through to clean extraction from the verified archive.
    }
    const stage = path.join(templateRoot, `.stage-${digest}-${randomUUID()}`);
    await fs.mkdir(stage, { mode: 0o700 });
    try {
      await tar.x({
        file: this.archivePath(digest),
        cwd: stage,
        strict: true,
        noChmod: true,
      });
      const integrity = await this.treeDigest(stage);
      const stageIntegrity = `${stage}.integrity`;
      await fs.writeFile(stageIntegrity, integrity, {
        mode: 0o600,
        flag: 'wx',
      });
      const matchesExistingTemplate = async (): Promise<boolean> => {
        try {
          return (
            (await fs.lstat(templateDir)).isDirectory() &&
            (await this.treeDigest(templateDir)) === integrity
          );
        } catch {
          return false;
        }
      };
      const hasValidIntegrity = async (): Promise<boolean> => {
        try {
          const stat = await fs.lstat(integrityPath);
          return (
            stat.isFile() &&
            (await fs.readFile(integrityPath, 'utf8')).trim() === integrity
          );
        } catch {
          return false;
        }
      };
      // Publish directly first so a concurrent process's live templateDir is
      // never moved or deleted; quarantine only if an existing entry is corrupt.
      try {
        await fs.rename(stage, templateDir);
        await fs.rename(stageIntegrity, integrityPath);
      } catch (renameError) {
        if (await matchesExistingTemplate()) {
          await fs.rename(stageIntegrity, integrityPath).catch(() => undefined);
          if (await hasValidIntegrity()) {
            return { dir: templateDir, integrity, archive: archiveFp };
          }
          throw renameError;
        }
        const stale = path.join(
          templateRoot,
          `.stale-${digest}-${randomUUID()}`,
        );
        await fs.rename(templateDir, stale).catch(() => undefined);
        await fs
          .rename(integrityPath, `${stale}.integrity`)
          .catch(() => undefined);
        try {
          await fs.rename(stage, templateDir);
          await fs.rename(stageIntegrity, integrityPath);
        } catch {
          if (await matchesExistingTemplate()) {
            await fs
              .rename(stageIntegrity, integrityPath)
              .catch(() => undefined);
            if (await hasValidIntegrity()) {
              return { dir: templateDir, integrity, archive: archiveFp };
            }
          }
          throw renameError;
        } finally {
          await fs
            .rm(stale, { recursive: true, force: true })
            .catch(() => undefined);
          await fs
            .rm(`${stale}.integrity`, { recursive: true, force: true })
            .catch(() => undefined);
        }
      }
      return { dir: templateDir, integrity, archive: archiveFp };
    } finally {
      await fs
        .rm(stage, { recursive: true, force: true })
        .catch(() => undefined);
      await fs.rm(`${stage}.integrity`, { force: true }).catch(() => undefined);
    }
  }

  private async seedVerifiedMaterialized(
    directory: string,
    integrity: string,
  ): Promise<void> {
    try {
      const { statDigest, maxTimestampNs } =
        await this.treeStatDigest(directory);
      const nowNs = BigInt(Date.now()) * 1_000_000n;
      if (nowNs - maxTimestampNs >= RACY_STAT_WINDOW_NS) {
        setLru(
          this.verifiedMaterialized,
          directory,
          { integrity, statDigest },
          MAX_VERIFIED_MATERIALIZED,
        );
      }
    } catch {
      // Leave uncached; verifyMaterialized will check on demand.
    }
  }

  private async verifyArchiveFile(digest: string): Promise<ArchiveFingerprint> {
    const archive = this.archivePath(digest);
    const maxAttempts = 4;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const fp = await this.statArchive(archive);
      if (!fp) throw new Error('Cached package archive unavailable.');
      const cachedArchive = this.verifiedArchives.get(digest);
      if (sameFingerprint(cachedArchive, fp)) {
        setLru(
          this.verifiedArchives,
          digest,
          cachedArchive!,
          MAX_VERIFIED_ARCHIVES,
        );
        return fp;
      }
      await this.hashAndValidateArchive(archive, digest);
      const after = await this.statArchive(archive);
      if (after && sameFingerprint(fp, after)) {
        setLru(this.verifiedArchives, digest, after, MAX_VERIFIED_ARCHIVES);
        return after;
      }
    }
    throw new Error('Cached package archive changed during verification.');
  }

  private async statArchive(
    archive: string,
  ): Promise<ArchiveFingerprint | null> {
    let stat: BigIntStats;
    try {
      stat = await fs.lstat(archive, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    if (
      !stat.isFile() ||
      stat.size <= 0n ||
      stat.size > BigInt(MANAGED_EXTENSION_ARCHIVE_MAX_BYTES)
    ) {
      return null;
    }
    return {
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
      ino: stat.ino,
    };
  }

  private async cloneDirectory(
    source: string,
    destination: string,
  ): Promise<void> {
    const files: Array<{ src: string; dst: string }> = [];
    const walk = async (srcDir: string, dstDir: string): Promise<void> => {
      const entries = await fs.readdir(srcDir, { withFileTypes: true });
      for (const entry of entries) {
        const src = path.join(srcDir, entry.name);
        const dst = path.join(dstDir, entry.name);
        if (entry.isDirectory()) {
          await fs.mkdir(dst, { mode: 0o700 });
          await walk(src, dst);
        } else if (entry.isFile()) {
          files.push({ src, dst });
        } else {
          throw new Error('Extension assets contain an unsafe entry.');
        }
      }
    };
    await walk(source, destination);
    await runWithConcurrency(files, CLONE_CONCURRENCY, async ({ src, dst }) => {
      await fs.copyFile(src, dst, fsConstants.COPYFILE_FICLONE);
    });
  }

  async restoreMaterialized(digest: string, directory: string): Promise<void> {
    this.assertDigest(digest);
    const isShared = this.isSharedSnapshot(digest, directory);
    if (
      !this.isMaterializedPath(digest, directory) ||
      !(await fs.lstat(this.directory)).isDirectory()
    )
      throw new Error('Extension cache scope conflicts.');
    try {
      await this.verifyMaterialized(digest, directory);
      return;
    } catch {
      this.verifiedMaterialized.delete(directory);
      this.verifiedTemplates.delete(digest);
      // Only explicit preparation repairs assets; ordinary tool reads only verify.
    }
    if (isShared) {
      await this.ensureTemplate(digest);
      await this.verifyMaterialized(digest, directory);
      return;
    }
    const fresh = await this.materialize(digest);
    const quarantine = path.join(this.directory, `.quarantine-${randomUUID()}`);
    const moveIfPresent = async (source: string, target: string) => {
      try {
        await fs.rename(source, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    };
    try {
      await moveIfPresent(directory, quarantine);
      await moveIfPresent(`${directory}.integrity`, `${quarantine}.integrity`);
      await fs.rename(fresh, directory);
      await fs.rename(`${fresh}.integrity`, `${directory}.integrity`);
      this.verifiedMaterialized.delete(directory);
      await this.verifyMaterialized(digest, directory);
      await fs.rm(quarantine, { recursive: true, force: true });
      await fs.rm(`${quarantine}.integrity`, { force: true });
    } finally {
      await fs.rm(fresh, { recursive: true, force: true });
      await fs.rm(`${fresh}.integrity`, { force: true });
    }
  }

  evictMaterialized(directory: string): void {
    this.verifiedMaterialized.delete(directory);
  }

  async verifyMaterialized(digest: string, directory: string): Promise<void> {
    this.assertDigest(digest);
    const isLegacyClone =
      path.dirname(directory) === this.directory &&
      path.basename(directory).startsWith(`${digest}-`);
    if (!this.isSharedSnapshot(digest, directory) && !isLegacyClone)
      throw new Error('Extension cache scope conflicts.');
    if (!(await fs.lstat(directory)).isDirectory())
      throw new Error('Extension cache root is unsafe.');
    const expected = (
      await fs.readFile(`${directory}.integrity`, 'utf8')
    ).trim();
    const { statDigest, maxTimestampNs } = await this.treeStatDigest(directory);
    const cached = this.verifiedMaterialized.get(directory);
    if (
      cached &&
      cached.integrity === expected &&
      cached.statDigest === statDigest
    ) {
      setLru(
        this.verifiedMaterialized,
        directory,
        cached,
        MAX_VERIFIED_MATERIALIZED,
      );
      return;
    }
    if ((await this.treeDigest(directory)) !== expected) {
      this.verifiedMaterialized.delete(directory);
      this.verifiedTemplates.delete(digest);
      throw new Error('Extension package assets drifted.');
    }
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    if (nowNs - maxTimestampNs >= RACY_STAT_WINDOW_NS) {
      setLru(
        this.verifiedMaterialized,
        directory,
        { integrity: expected, statDigest },
        MAX_VERIFIED_MATERIALIZED,
      );
    }
  }

  private async treeStatDigest(
    directory: string,
  ): Promise<{ statDigest: string; maxTimestampNs: bigint }> {
    const hash = createHash('sha256');
    let maxTimestampNs = 0n;
    const visit = async (relative: string): Promise<void> => {
      const entries = await fs.readdir(path.join(directory, relative), {
        withFileTypes: true,
      });
      for (const entry of entries.sort((a, b) =>
        a.name.localeCompare(b.name, 'en'),
      )) {
        const child = path.posix.join(relative, entry.name);
        if (!entry.isDirectory() && !entry.isFile())
          throw new Error('Extension assets contain an unsafe entry.');
        const fullPath = path.join(directory, child);
        const stat = await fs.lstat(fullPath, { bigint: true });
        if (
          entry.isDirectory() !== stat.isDirectory() ||
          entry.isFile() !== stat.isFile()
        )
          throw new Error('Extension assets contain an unsafe entry.');
        if (stat.mtimeNs > maxTimestampNs) maxTimestampNs = stat.mtimeNs;
        if (stat.ctimeNs > maxTimestampNs) maxTimestampNs = stat.ctimeNs;
        hash.update(
          JSON.stringify([
            child,
            entry.isDirectory() ? 'directory' : 'file',
            stat.ino.toString(),
            stat.size.toString(),
            stat.mtimeNs.toString(),
            stat.ctimeNs.toString(),
          ]),
        );
        if (entry.isDirectory()) await visit(child);
      }
    };
    await visit('');
    return { statDigest: hash.digest('hex'), maxTimestampNs };
  }

  private async treeDigest(directory: string): Promise<string> {
    const hash = createHash('sha256');
    const visit = async (relative: string): Promise<void> => {
      const entries = await fs.readdir(path.join(directory, relative), {
        withFileTypes: true,
      });
      for (const entry of entries.sort((a, b) =>
        a.name.localeCompare(b.name, 'en'),
      )) {
        const child = path.posix.join(relative, entry.name);
        if (!entry.isDirectory() && !entry.isFile())
          throw new Error('Extension assets contain an unsafe entry.');
        hash.update(
          JSON.stringify([child, entry.isDirectory() ? 'directory' : 'file']),
        );
        if (entry.isDirectory()) await visit(child);
        else {
          const content = createHash('sha256');
          for await (const chunk of createReadStream(
            path.join(directory, child),
          ))
            content.update(chunk);
          hash.update(content.digest());
        }
      }
    };
    await visit('');
    return hash.digest('hex');
  }

  private async hashAndValidateArchive(
    file: string,
    expectedDigest: string,
  ): Promise<void> {
    const opened = await openNoFollowRegularFileForRead(file);
    if (!opened.ok) {
      throw new Error('Cached package archive unavailable.');
    }
    if (
      opened.stat.size <= 0 ||
      opened.stat.size > MANAGED_EXTENSION_ARCHIVE_MAX_BYTES
    ) {
      await opened.handle.close().catch(() => undefined);
      throw new Error('Cached package archive unavailable.');
    }
    const stream = opened.handle.createReadStream({ autoClose: true });
    const iterator = stream[Symbol.asyncIterator]();
    const hash = createHash('sha256');
    let eof = false;
    const nextChunk = async (): Promise<Uint8Array | undefined> => {
      if (eof) return undefined;
      const step = await iterator.next();
      if (step.done) {
        eof = true;
        return undefined;
      }
      const bytes =
        typeof step.value === 'string' ? Buffer.from(step.value) : step.value;
      hash.update(bytes);
      return bytes;
    };
    const source = async function* (): AsyncGenerator<Uint8Array> {
      while (true) {
        const bytes = await nextChunk();
        if (!bytes) return;
        yield bytes;
      }
    };
    let tarError: unknown;
    try {
      await tar.t({
        input: source(),
        strict: true,
        onEntry: this.createArchiveEntryValidator(),
      });
    } catch (error) {
      tarError = error;
    }
    try {
      while (!eof) {
        await nextChunk();
      }
    } finally {
      stream.destroy();
    }
    if (hash.digest('hex') !== expectedDigest) {
      this.verifiedArchives.delete(expectedDigest);
      this.verifiedTemplates.delete(expectedDigest);
      throw new Error('Cached package archive digest mismatch.');
    }
    if (tarError !== undefined) {
      throw tarError;
    }
  }

  private createArchiveEntryValidator(): (entry: tar.ReadEntry) => void {
    let count = 0;
    let bytes = 0;
    let pathBytes = 0;
    const seen = new Set<string>();
    return (entry) => {
      const normalized = path.posix.normalize(entry.path).replace(/\/$/u, '');
      count++;
      bytes += entry.size;
      pathBytes += Buffer.byteLength(entry.path);
      if (
        !['File', 'Directory', 'OldFile', 'ContiguousFile'].includes(
          entry.type,
        ) ||
        entry.path.includes('\\') ||
        entry.path.includes('\0') ||
        path.posix.isAbsolute(entry.path) ||
        /^[a-zA-Z]:/u.test(entry.path) ||
        normalized === '..' ||
        normalized.startsWith('../') ||
        seen.has(normalized) ||
        count > MAX_ARCHIVE_ENTRIES ||
        bytes > MAX_ARCHIVE_EXPANDED_BYTES ||
        pathBytes > MAX_ARCHIVE_PATH_BYTES
      ) {
        throw new Error('Unsafe package archive.');
      }
      seen.add(normalized);
    };
  }

  private async validateArchive(file: string): Promise<void> {
    await tar.t({
      file,
      strict: true,
      onEntry: this.createArchiveEntryValidator(),
    });
  }

  private archivePath(digest: string): string {
    return path.join(this.directory, `${digest}.tar.gz`);
  }

  private assertDigest(digest: string): void {
    if (!DIGEST.test(digest)) throw new Error('Invalid package digest.');
  }
}
