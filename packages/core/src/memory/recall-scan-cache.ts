/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  isStatRacy,
  MIN_RACY_FILE_AGE_MS,
  type StatFingerprint,
} from './memory-bootstrap-cache.js';
import {
  AUTO_MEMORY_ARCHIVE_DIRNAME,
  resolveTrustedMemoryRoot,
  type TrustedMemoryAccessOptions,
  type TrustedMemoryFile,
} from './trusted-memory-filesystem.js';
import type { AutoMemoryScope } from './types.js';
import type {
  AutoMemoryDocumentCache,
  AutoMemoryDocumentCacheEntry,
} from './structured-scan.js';
import type { MemoryMetadataCorpusStatus } from './metadata-migration.js';

export const SHARED_AUTO_MEMORY_DOCUMENT_CACHE_MAX_ENTRIES = 8_192;
export const DIRECTORY_LISTING_CACHE_MAX_ENTRIES = 64;
export const MAX_WATCHED_DIRS_PER_ROOT = 256;
export const CORPUS_STATUS_CACHE_MAX_ENTRIES = 32;
export const CORPUS_STATUS_CACHE_TTL_MS = 30_000;
export const MAX_WITNESS_LEGACY_FILES = 4;

const DIRECTORY_STAT_CONCURRENCY = 32;
const FILE_REALPATH_CONCURRENCY = 32;

// Capture native setImmediate at module load so cooperative yielding never
// deadlocks tests that install fake timers.
const nativeSetImmediate = globalThis.setImmediate;

export function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    nativeSetImmediate(resolve);
  });
}

export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  let nextIndex = 0;
  let failed = false;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!failed && nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        try {
          await worker(items[index]!, index);
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }),
  );
}

export function createCooperativeYielder(
  parseBatchSize: number,
  handledBatchSize: number,
): (parsed: boolean) => Promise<void> {
  let parsedSinceYield = 0;
  let handledSinceYield = 0;
  let pendingYield: Promise<void> | null = null;

  return async (parsed: boolean): Promise<void> => {
    if (parsed) {
      parsedSinceYield += 1;
    }
    handledSinceYield += 1;
    if (
      parsedSinceYield >= parseBatchSize ||
      handledSinceYield >= handledBatchSize
    ) {
      parsedSinceYield = 0;
      handledSinceYield = 0;
      if (!pendingYield) {
        pendingYield = yieldToEventLoop().finally(() => {
          pendingYield = null;
        });
      }
      await pendingYield;
    } else if (pendingYield) {
      await pendingYield;
    }
  };
}

export class BoundedAutoMemoryDocumentCache extends Map<
  string,
  AutoMemoryDocumentCacheEntry
> {
  private readonly maxEntries: number;

  constructor(maxEntries = SHARED_AUTO_MEMORY_DOCUMENT_CACHE_MAX_ENTRIES) {
    super();
    this.maxEntries = Math.max(1, maxEntries);
  }

  override get(key: string): AutoMemoryDocumentCacheEntry | undefined {
    const entry = super.get(key);
    if (entry !== undefined) {
      super.delete(key);
      super.set(key, entry);
    }
    return entry;
  }

  override set(key: string, value: AutoMemoryDocumentCacheEntry): this {
    if (super.has(key)) {
      super.delete(key);
    }
    super.set(key, value);
    while (this.size > this.maxEntries) {
      const oldest = this.keys().next().value;
      if (oldest === undefined) break;
      super.delete(oldest);
    }
    return this;
  }
}

export interface DirectoryStatFingerprint {
  path: string;
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface DirectoryListingCacheRecord {
  files: readonly TrustedMemoryFile[];
  directories: readonly DirectoryStatFingerprint[];
}

export interface TrustedMemoryListingResult {
  exists: boolean;
  resolvedRoot?: string;
  files: TrustedMemoryFile[];
  directories?: readonly DirectoryStatFingerprint[];
  unreadableDirs: number;
  cacheHit: boolean;
}

export interface CorpusRootWatchEntry {
  scope: AutoMemoryScope;
  root: string;
  trustedAnchor: string;
  exists: boolean;
  resolvedRoot?: string;
}

export interface CorpusWitnessFileEntry {
  resolvedPath: string;
  stat: StatFingerprint;
}

interface CorpusStatusCacheRecord {
  cachedAtMs: number;
  roots: readonly CorpusRootWatchEntry[];
  directories: readonly DirectoryStatFingerprint[];
  witnesses: readonly CorpusWitnessFileEntry[];
  status: MemoryMetadataCorpusStatus;
}

const sharedDocumentCache = new BoundedAutoMemoryDocumentCache();
const directoryListingCache = new Map<string, DirectoryListingCacheRecord>();
const corpusStatusCache = new Map<string, CorpusStatusCacheRecord>();
let directoryListingHits = 0;
let corpusStatusHits = 0;

function setLru<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function comparable(filePath: string): string {
  const normalized = path.normalize(filePath);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(comparable(root), comparable(candidate));
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) &&
      relative !== '..' &&
      !path.isAbsolute(relative))
  );
}

function greatestCommonDivisor(a: bigint, b: bigint): bigint {
  while (b !== 0n) {
    [a, b] = [b, a % b];
  }
  return a < 0n ? -a : a;
}

function timestampCoherenceSeparationMs(timestampNs: bigint): number {
  if (timestampNs % 1_000_000_000n === 0n) {
    return 2_000 + MIN_RACY_FILE_AGE_MS;
  }
  const alignedMs = Number(
    greatestCommonDivisor(timestampNs, 1_000_000_000n) / 1_000_000n,
  );
  return MIN_RACY_FILE_AGE_MS + alignedMs;
}

function isStatSettled(
  stat: { mtimeNs: bigint; ctimeNs: bigint },
  nowMs: number,
): boolean {
  if (isStatRacy(stat, nowMs)) {
    return false;
  }
  const ctimeMs = Number(stat.ctimeNs / 1_000_000n);
  return nowMs - ctimeMs >= MIN_RACY_FILE_AGE_MS;
}

function isTimestampCoherentWithStart(
  stat: { mtimeNs: bigint; ctimeNs: bigint },
  startedAtMs: number,
  nowMs: number,
): boolean {
  if (!isStatSettled(stat, nowMs)) {
    return false;
  }
  const mtimeMs = Number(stat.mtimeNs / 1_000_000n);
  const ctimeMs = Number(stat.ctimeNs / 1_000_000n);
  return (
    mtimeMs < startedAtMs - timestampCoherenceSeparationMs(stat.mtimeNs) &&
    ctimeMs < startedAtMs - timestampCoherenceSeparationMs(stat.ctimeNs)
  );
}

async function lstatDirectoryFingerprint(
  dirPath: string,
): Promise<DirectoryStatFingerprint | null> {
  try {
    const st = await fs.lstat(dirPath, { bigint: true });
    if (!st.isDirectory() || st.isSymbolicLink()) {
      return null;
    }
    return {
      path: dirPath,
      dev: st.dev,
      ino: st.ino,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
    };
  } catch {
    return null;
  }
}

function directoryFingerprintsMatch(
  a: DirectoryStatFingerprint,
  b: DirectoryStatFingerprint,
): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

async function verifyDirectoryFingerprints(
  directories: readonly DirectoryStatFingerprint[],
  nowMs: number,
): Promise<boolean> {
  let allMatch = true;
  await runWithConcurrency(
    directories,
    DIRECTORY_STAT_CONCURRENCY,
    async (expected) => {
      if (!allMatch) return;
      const actual = await lstatDirectoryFingerprint(expected.path);
      if (
        !actual ||
        !directoryFingerprintsMatch(expected, actual) ||
        !isStatSettled(actual, nowMs)
      ) {
        allMatch = false;
      }
    },
  );
  return allMatch;
}

export async function listTrustedMemoryMarkdownFilesCached(
  root: string,
  trustedAnchor: string,
  excludedFilename: string,
  options: TrustedMemoryAccessOptions = {},
): Promise<TrustedMemoryListingResult> {
  const resolvedRoot = await resolveTrustedMemoryRoot(
    root,
    trustedAnchor,
    options,
  );
  if (!resolvedRoot) {
    return {
      exists: false,
      files: [],
      unreadableDirs: 0,
      cacheHit: false,
    };
  }

  const cacheKey = `${root}\0${resolvedRoot}\0${trustedAnchor}\0${excludedFilename}\0${options.followRootSymlink ? '1' : '0'}`;
  const cached = directoryListingCache.get(cacheKey);
  if (cached) {
    const nowMs = Date.now();
    const valid = await verifyDirectoryFingerprints(cached.directories, nowMs);
    if (valid) {
      setLru(
        directoryListingCache,
        cacheKey,
        cached,
        DIRECTORY_LISTING_CACHE_MAX_ENTRIES,
      );
      directoryListingHits += 1;
      return {
        exists: true,
        resolvedRoot,
        files: [...cached.files],
        directories: cached.directories,
        unreadableDirs: 0,
        cacheHit: true,
      };
    }
    directoryListingCache.delete(cacheKey);
  }

  const walkStartedAtMs = Date.now();
  const candidateFiles: Array<{ relativePath: string; absolutePath: string }> =
    [];
  const dirPaths: string[] = [resolvedRoot];
  let unreadableDirs = 0;
  let sawTransientError = false;

  const visit = async (
    directory: string,
    relativeDir: string,
  ): Promise<void> => {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    if (relativeDir !== '') {
      dirPaths.push(path.join(resolvedRoot, relativeDir));
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (
        relativeDir === '' &&
        entry.isDirectory() &&
        entry.name.toLowerCase() === AUTO_MEMORY_ARCHIVE_DIRNAME
      ) {
        continue;
      }
      const relativePath = relativeDir
        ? path.join(relativeDir, entry.name)
        : entry.name;
      const absolutePath = path.join(directory, entry.name);
      try {
        if (entry.isDirectory()) {
          await visit(absolutePath, relativePath);
        } else if (
          entry.isFile() &&
          entry.name.endsWith('.md') &&
          entry.name !== excludedFilename
        ) {
          candidateFiles.push({ relativePath, absolutePath });
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'EACCES') throw error;
        sawTransientError = true;
        if (code === 'EACCES' && entry.isDirectory()) {
          unreadableDirs += 1;
          options.onUnreadableDir?.(relativePath);
        }
      }
    }
  };

  await visit(root, '');

  const files: TrustedMemoryFile[] = [];
  await runWithConcurrency(
    candidateFiles,
    FILE_REALPATH_CONCURRENCY,
    async ({ relativePath, absolutePath }) => {
      try {
        const resolvedPath = await fs.realpath(absolutePath);
        if (isWithin(resolvedRoot, resolvedPath)) {
          files.push({
            relativePath:
              path.sep === '\\'
                ? relativePath.replaceAll('\\', '/')
                : relativePath,
            resolvedPath,
          });
        } else {
          sawTransientError = true;
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'EACCES') throw error;
        sawTransientError = true;
      }
    },
  );

  files.sort((a, b) =>
    a.relativePath < b.relativePath
      ? -1
      : a.relativePath > b.relativePath
        ? 1
        : 0,
  );

  let directories: DirectoryStatFingerprint[] | undefined;
  if (
    unreadableDirs === 0 &&
    !sawTransientError &&
    dirPaths.length <= MAX_WATCHED_DIRS_PER_ROOT
  ) {
    const nowMs = Date.now();
    const collected: Array<DirectoryStatFingerprint | null> = new Array(
      dirPaths.length,
    ).fill(null);
    let coherent = true;
    await runWithConcurrency(
      dirPaths,
      DIRECTORY_STAT_CONCURRENCY,
      async (dirPath, index) => {
        if (!coherent) return;
        const fp = await lstatDirectoryFingerprint(dirPath);
        if (!fp || !isTimestampCoherentWithStart(fp, walkStartedAtMs, nowMs)) {
          coherent = false;
          return;
        }
        collected[index] = fp;
      },
    );
    if (coherent && collected.every((fp) => fp !== null)) {
      directories = collected as DirectoryStatFingerprint[];
      setLru(
        directoryListingCache,
        cacheKey,
        { files: [...files], directories },
        DIRECTORY_LISTING_CACHE_MAX_ENTRIES,
      );
    }
  }

  return {
    exists: true,
    resolvedRoot,
    files,
    directories,
    unreadableDirs,
    cacheHit: false,
  };
}

export async function lookupCachedCorpusStatus(
  cacheKey: string,
  nowMs: number = Date.now(),
): Promise<MemoryMetadataCorpusStatus | undefined> {
  const record = corpusStatusCache.get(cacheKey);
  if (!record) {
    return undefined;
  }
  if (
    nowMs < record.cachedAtMs ||
    nowMs - record.cachedAtMs > CORPUS_STATUS_CACHE_TTL_MS
  ) {
    corpusStatusCache.delete(cacheKey);
    return undefined;
  }

  try {
    for (const entry of record.roots) {
      if (!entry.exists) {
        const present = await fs
          .lstat(entry.root)
          .then(() => true)
          .catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
              return false;
            }
            return true;
          });
        if (present) {
          corpusStatusCache.delete(cacheKey);
          return undefined;
        }
      } else {
        const currentResolved = await resolveTrustedMemoryRoot(
          entry.root,
          entry.trustedAnchor,
          { followRootSymlink: false },
        );
        if (currentResolved !== entry.resolvedRoot) {
          corpusStatusCache.delete(cacheKey);
          return undefined;
        }
      }
    }

    const dirsValid = await verifyDirectoryFingerprints(
      record.directories,
      nowMs,
    );
    if (!dirsValid) {
      corpusStatusCache.delete(cacheKey);
      return undefined;
    }

    let witnessesValid = true;
    await runWithConcurrency(
      record.witnesses,
      DIRECTORY_STAT_CONCURRENCY,
      async (witness) => {
        if (!witnessesValid) return;
        const actual = await fs
          .lstat(witness.resolvedPath, { bigint: true })
          .catch(() => null);
        if (
          !actual ||
          actual.isSymbolicLink() ||
          actual.isDirectory() ||
          actual.dev !== witness.stat.dev ||
          actual.ino !== witness.stat.ino ||
          actual.size !== witness.stat.size ||
          actual.mtimeNs !== witness.stat.mtimeNs ||
          actual.ctimeNs !== witness.stat.ctimeNs ||
          !isStatSettled(actual, nowMs)
        ) {
          witnessesValid = false;
        }
      },
    );
    if (!witnessesValid) {
      corpusStatusCache.delete(cacheKey);
      return undefined;
    }
  } catch {
    corpusStatusCache.delete(cacheKey);
    return undefined;
  }

  setLru(corpusStatusCache, cacheKey, record, CORPUS_STATUS_CACHE_MAX_ENTRIES);
  corpusStatusHits += 1;
  return {
    ...record.status,
    legacyByScope: { ...record.status.legacyByScope },
  };
}

export function storeCachedCorpusStatus(
  cacheKey: string,
  input: {
    roots: readonly CorpusRootWatchEntry[];
    directories: readonly DirectoryStatFingerprint[];
    witnesses: readonly CorpusWitnessFileEntry[];
    status: MemoryMetadataCorpusStatus;
  },
  scanStartedAtMs: number,
  nowMs: number = Date.now(),
): boolean {
  // Only cache definite non-ready corpus states (verified legacy witnesses).
  // Transitions into structured mode (ready: true) always verify every file.
  if (input.status.ready || input.witnesses.length === 0) {
    return false;
  }
  for (const dir of input.directories) {
    if (!isTimestampCoherentWithStart(dir, scanStartedAtMs, nowMs)) {
      return false;
    }
  }
  for (const witness of input.witnesses) {
    if (!isTimestampCoherentWithStart(witness.stat, scanStartedAtMs, nowMs)) {
      return false;
    }
  }
  setLru(
    corpusStatusCache,
    cacheKey,
    {
      cachedAtMs: nowMs,
      roots: [...input.roots],
      directories: [...input.directories],
      witnesses: [...input.witnesses],
      status: {
        ...input.status,
        legacyByScope: { ...input.status.legacyByScope },
      },
    },
    CORPUS_STATUS_CACHE_MAX_ENTRIES,
  );
  return true;
}

export function getSharedAutoMemoryDocumentCache(): AutoMemoryDocumentCache {
  return sharedDocumentCache;
}

export function clearSharedAutoMemoryDocumentCache(): void {
  sharedDocumentCache.clear();
}

export function invalidateMemoryMetadataCorpusStatusCache(): void {
  corpusStatusCache.clear();
}

export function clearAutoMemoryScanCaches(): void {
  sharedDocumentCache.clear();
  directoryListingCache.clear();
  corpusStatusCache.clear();
  directoryListingHits = 0;
  corpusStatusHits = 0;
}

export function getAutoMemoryScanCacheStats(): {
  sharedDocuments: number;
  directoryListings: number;
  directoryListingHits: number;
  corpusStatuses: number;
  corpusStatusHits: number;
} {
  return {
    sharedDocuments: sharedDocumentCache.size,
    directoryListings: directoryListingCache.size,
    directoryListingHits,
    corpusStatuses: corpusStatusCache.size,
    corpusStatusHits,
  };
}
