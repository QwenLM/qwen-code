/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { RuleFile } from '../config/rulesDiscovery.js';
import type { InstructionsLoadedNotification } from './memoryDiscovery.js';

export interface StatFingerprint {
  exists: true;
  isDirectory: boolean;
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

export interface MissingPathFingerprint {
  exists: false;
}

export type PathFingerprint = StatFingerprint | MissingPathFingerprint;

export interface WatchedPathEntry {
  path: string;
  fingerprint: PathFingerprint;
}

export interface StructuredMemoryFileCacheEntry {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  relativePath: string;
  sourceHash: string;
  legacy: boolean;
}

export interface HierarchicalMemorySnapshotPayload {
  memoryContent: string;
  fileCount: number;
  contextFilePaths: readonly string[];
  ruleCount: number;
  conditionalRules: readonly RuleFile[];
  ignoredExtensionRules?: readonly string[];
  projectRoot: string;
}

interface HierarchicalMemoryCacheRecord {
  watchedPaths: readonly WatchedPathEntry[];
  notifications: readonly InstructionsLoadedNotification[];
  payload: HierarchicalMemorySnapshotPayload;
}

const STRUCTURED_FILE_CACHE_MAX_ENTRIES = 8_192;
const HIERARCHICAL_CACHE_MAX_ENTRIES = 32;
export const HIERARCHICAL_MAX_WATCHED_PATHS = 128;

// Files modified within the filesystem timestamp quantum may undergo a
// same-length edit without an observable mtime change (Git's racy-clean rule).
export const MIN_RACY_FILE_AGE_MS = 50;

const structuredFileCache = new Map<string, StructuredMemoryFileCacheEntry>();
const hierarchicalMemoryCache = new Map<
  string,
  HierarchicalMemoryCacheRecord
>();
let structuredCacheHits = 0;
let hierarchicalCacheHits = 0;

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

export function isStatRacy(
  stat: Pick<StatFingerprint, 'mtimeNs'>,
  nowMs: number = Date.now(),
): boolean {
  const mtimeMs = Number(stat.mtimeNs / 1_000_000n);
  return nowMs - mtimeMs < MIN_RACY_FILE_AGE_MS;
}

function greatestCommonDivisor(a: bigint, b: bigint): bigint {
  while (b !== 0n) {
    [a, b] = [b, a % b];
  }
  return a < 0n ? -a : a;
}

// Coarse-granularity filesystems store timestamps in quanta (e.g. 100 ms,
// 250 ms, 1 s, or 2 s for FAT), so an edit landing just after load start can
// truncate below the 50 ms clock-lag window and still carry a stale quantum.
// A timestamp's gcd with one second is a lower bound on any sub-second
// quantization dividing that second; require that quantum plus the clock-lag
// window from the load start (and hence from now). Whole-second timestamps can
// still come from 2 s FAT-style quantization, so they require a 2 s window
// plus the clock lag.
function timestampCoherenceSeparationMs(timestampNs: bigint): number {
  if (timestampNs % 1_000_000_000n === 0n) {
    return 2_000 + MIN_RACY_FILE_AGE_MS;
  }
  const alignedMs = Number(
    greatestCommonDivisor(timestampNs, 1_000_000_000n) / 1_000_000n,
  );
  return MIN_RACY_FILE_AGE_MS + alignedMs;
}

export async function statPathFingerprint(
  targetPath: string,
): Promise<PathFingerprint> {
  try {
    const st = await fs.stat(targetPath, { bigint: true });
    return {
      exists: true,
      isDirectory: st.isDirectory(),
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
    };
  } catch (error: unknown) {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code)
        : '';
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { exists: false };
    }
    throw error;
  }
}

function fingerprintsMatch(a: PathFingerprint, b: PathFingerprint): boolean {
  if (!a.exists && !b.exists) return true;
  if (!a.exists || !b.exists) return false;
  return (
    a.isDirectory === b.isDirectory &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

export function getCachedStructuredMemoryFile(
  resolvedPath: string,
  relativePath: string,
  stat: StatFingerprint,
  nowMs: number = Date.now(),
): { sourceHash: string; legacy: boolean } | undefined {
  if (isStatRacy(stat, nowMs)) {
    return undefined;
  }
  const cached = structuredFileCache.get(resolvedPath);
  if (!cached) {
    return undefined;
  }
  if (
    cached.relativePath !== relativePath ||
    cached.dev !== stat.dev ||
    cached.ino !== stat.ino ||
    cached.size !== stat.size ||
    cached.mtimeNs !== stat.mtimeNs ||
    cached.ctimeNs !== stat.ctimeNs
  ) {
    structuredFileCache.delete(resolvedPath);
    return undefined;
  }
  setLru(
    structuredFileCache,
    resolvedPath,
    cached,
    STRUCTURED_FILE_CACHE_MAX_ENTRIES,
  );
  structuredCacheHits += 1;
  return { sourceHash: cached.sourceHash, legacy: cached.legacy };
}

export function setCachedStructuredMemoryFile(
  resolvedPath: string,
  relativePath: string,
  stat: StatFingerprint,
  value: { sourceHash: string; legacy: boolean },
  nowMs: number = Date.now(),
): void {
  if (isStatRacy(stat, nowMs)) {
    return;
  }
  setLru(
    structuredFileCache,
    resolvedPath,
    {
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
      relativePath,
      sourceHash: value.sourceHash,
      legacy: value.legacy,
    },
    STRUCTURED_FILE_CACHE_MAX_ENTRIES,
  );
}

export interface HierarchicalMemoryCacheKeyInput {
  currentWorkingDirectory: string;
  includeDirectories: readonly string[];
  userHomePath: string;
  globalQwenDir: string;
  extensionContextFilePaths: readonly string[];
  folderTrust: boolean;
  explicitOnly: boolean;
  importFormat: 'flat' | 'tree';
  contextRuleExcludes: readonly string[];
  extensionRuleSources: ReadonlyArray<{ name: string; dir: string }>;
  memoryFilenames: readonly string[];
}

export function buildHierarchicalMemoryCacheKey(
  input: HierarchicalMemoryCacheKeyInput,
): string {
  return JSON.stringify({
    cwd: path.resolve(input.currentWorkingDirectory),
    includeDirs: input.includeDirectories.map((d) =>
      d ? path.resolve(d) : '',
    ),
    home: path.resolve(input.userHomePath),
    globalQwenDir: path.resolve(input.globalQwenDir),
    extContext: input.extensionContextFilePaths.map((p) => path.resolve(p)),
    trust: input.folderTrust,
    explicitOnly: input.explicitOnly,
    importFormat: input.importFormat,
    ruleExcludes: input.contextRuleExcludes,
    extRules: input.extensionRuleSources.map((s) => [
      s.name,
      path.resolve(s.dir),
    ]),
    memoryFilenames: input.memoryFilenames,
  });
}

export async function lookupHierarchicalMemorySnapshot(
  cacheKey: string,
  nowMs: number = Date.now(),
): Promise<
  | {
      payload: HierarchicalMemorySnapshotPayload;
      notifications: readonly InstructionsLoadedNotification[];
    }
  | undefined
> {
  const record = hierarchicalMemoryCache.get(cacheKey);
  if (!record) {
    return undefined;
  }
  try {
    const currentFingerprints = await Promise.all(
      record.watchedPaths.map((entry) => statPathFingerprint(entry.path)),
    );
    for (let i = 0; i < record.watchedPaths.length; i++) {
      const expected = record.watchedPaths[i]!.fingerprint;
      const actual = currentFingerprints[i]!;
      if (!fingerprintsMatch(expected, actual)) {
        hierarchicalMemoryCache.delete(cacheKey);
        return undefined;
      }
      if (actual.exists && isStatRacy(actual, nowMs)) {
        hierarchicalMemoryCache.delete(cacheKey);
        return undefined;
      }
    }
  } catch {
    hierarchicalMemoryCache.delete(cacheKey);
    return undefined;
  }

  setLru(
    hierarchicalMemoryCache,
    cacheKey,
    record,
    HIERARCHICAL_CACHE_MAX_ENTRIES,
  );
  hierarchicalCacheHits += 1;
  return {
    payload: record.payload,
    notifications: record.notifications,
  };
}

export async function storeHierarchicalMemorySnapshot(
  cacheKey: string,
  watchedPathCandidates: ReadonlySet<string>,
  notifications: readonly InstructionsLoadedNotification[],
  payload: HierarchicalMemorySnapshotPayload,
  loadStartedAtMs: number,
  nowMs: number = Date.now(),
): Promise<boolean> {
  if (watchedPathCandidates.size > HIERARCHICAL_MAX_WATCHED_PATHS) {
    return false;
  }
  const uniquePaths = Array.from(watchedPathCandidates);
  try {
    const fingerprints = await Promise.all(
      uniquePaths.map((p) => statPathFingerprint(p)),
    );
    const watchedPaths: WatchedPathEntry[] = [];
    // Kernel filesystem timestamps come from the coarse clock and can lag
    // Date.now() by up to a tick, and coarse-granularity filesystems can
    // truncate them by a whole quantum, so a file touched just after the load
    // started can still carry a timestamp before loadStartedAtMs. Require a
    // granularity-aware quantum of separation to reject those edits.
    for (let i = 0; i < uniquePaths.length; i++) {
      const fp = fingerprints[i]!;
      if (fp.exists && isStatRacy(fp, nowMs)) {
        return false;
      }
      // Fingerprints are taken after the content was read. A path touched
      // around the load start would pair this payload's old bytes with a
      // fingerprint of the new file, pinning stale content for every later
      // hit. ctime is included because utimes can backdate mtime.
      if (
        fp.exists &&
        (Number(fp.mtimeNs / 1_000_000n) >=
          loadStartedAtMs - timestampCoherenceSeparationMs(fp.mtimeNs) ||
          Number(fp.ctimeNs / 1_000_000n) >=
            loadStartedAtMs - timestampCoherenceSeparationMs(fp.ctimeNs))
      ) {
        return false;
      }
      watchedPaths.push({ path: uniquePaths[i]!, fingerprint: fp });
    }
    setLru(
      hierarchicalMemoryCache,
      cacheKey,
      {
        watchedPaths,
        notifications: notifications.map((n) => ({ ...n })),
        payload: {
          ...payload,
          contextFilePaths: [...payload.contextFilePaths],
          conditionalRules: payload.conditionalRules.map((rule) => ({
            ...rule,
            ...(rule.paths ? { paths: [...rule.paths] } : {}),
          })),
          ...(payload.ignoredExtensionRules
            ? { ignoredExtensionRules: [...payload.ignoredExtensionRules] }
            : {}),
        },
      },
      HIERARCHICAL_CACHE_MAX_ENTRIES,
    );
    return true;
  } catch {
    return false;
  }
}

export async function collectDirectoryTreePathsForWatch(
  rootDir: string,
  target: Set<string>,
  limit: number = HIERARCHICAL_MAX_WATCHED_PATHS,
): Promise<boolean> {
  if (target.size >= limit) return false;
  target.add(rootDir);
  let entries;
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code)
        : '';
    // An absent directory is fully observed: its parent is watched, so creating
    // it later changes that parent. Any other failure leaves the subtree
    // unenumerated, and claiming coverage would let an edit inside it go unseen.
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      target.add(path.dirname(rootDir));
      return target.size <= limit;
    }
    return false;
  }
  for (const entry of entries) {
    if (target.size >= limit) return false;
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      const ok = await collectDirectoryTreePathsForWatch(
        fullPath,
        target,
        limit,
      );
      if (!ok) return false;
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      target.add(fullPath);
    }
  }
  return target.size <= limit;
}

export function clearMemoryBootstrapCache(): void {
  structuredFileCache.clear();
  hierarchicalMemoryCache.clear();
  structuredCacheHits = 0;
  hierarchicalCacheHits = 0;
}

export function getMemoryBootstrapCacheStats(): {
  structuredFiles: number;
  hierarchicalSnapshots: number;
  structuredHits: number;
  hierarchicalHits: number;
} {
  return {
    structuredFiles: structuredFileCache.size,
    hierarchicalSnapshots: hierarchicalMemoryCache.size,
    structuredHits: structuredCacheHits,
    hierarchicalHits: hierarchicalCacheHits,
  };
}
