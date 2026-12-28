/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { RuleFile } from '../config/rulesDiscovery.js';
import { findProjectRoot } from '../utils/projectRoot.js';
import { stripAnsiAndControl } from '../utils/textUtils.js';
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

export type RepoPathSignature =
  | { kind: 'missing' }
  | { kind: 'file'; contentHash: string }
  | { kind: 'directory'; entriesHash?: string }
  | { kind: 'other' };

export interface WatchedPathEntry {
  path: string;
  fingerprint: PathFingerprint;
  /**
   * Present when `path` lies inside the payload's project root. Another
   * checkout of the same repository maps it under its own root and validates
   * the content signature instead of inode/mtime (which a fresh checkout
   * always changes).
   */
  repoRelativePath?: string;
  repoSignature?: RepoPathSignature;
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
  checkoutRoot: string;
  originWorkingDirectory?: string;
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

export function setLru<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxSize: number,
): void {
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
export function timestampCoherenceSeparationMs(timestampNs: bigint): number {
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
  /**
   * Stable repository identity (the canonical git common directory) so linked
   * worktrees of one repository share a cache entry while distinct
   * repositories and plain workspaces stay isolated.
   */
  repositoryIdentity?: string;
  relativeWorkingDirectory?: string;
}

export interface MemoryCacheScope {
  repositoryIdentity: string;
  relativeWorkingDirectory: string;
  projectRoot: string | null;
}

async function resolveGitCommonDir(
  projectRoot: string,
): Promise<string | null> {
  const gitEntry = path.join(projectRoot, '.git');
  let stat;
  try {
    stat = await fs.lstat(gitEntry);
  } catch {
    return null;
  }
  let commonDir: string | null = null;
  if (stat.isDirectory()) {
    commonDir = gitEntry;
  } else if (stat.isFile()) {
    const content = await fs.readFile(gitEntry, 'utf8').catch(() => '');
    const match = /^gitdir:[ \t]*(.+)$/m.exec(content);
    if (!match) return null;
    const gitDirRaw = match[1]!.replace(/\r$/, '');
    const gitDir = path.isAbsolute(gitDirRaw)
      ? gitDirRaw
      : path.resolve(projectRoot, gitDirRaw);
    try {
      const commonRaw = (
        await fs.readFile(path.join(gitDir, 'commondir'), 'utf8')
      ).replace(/\r?\n$/, '');
      commonDir = path.isAbsolute(commonRaw)
        ? commonRaw
        : path.resolve(gitDir, commonRaw);
    } catch {
      commonDir = gitDir;
    }
  }
  if (!commonDir) return null;
  try {
    return await fs.realpath(commonDir);
  } catch {
    return path.resolve(commonDir);
  }
}

export async function resolveMemoryCacheScope(
  currentWorkingDirectory: string,
): Promise<MemoryCacheScope> {
  const resolvedCwd = path.resolve(currentWorkingDirectory);
  const projectRoot = await findProjectRoot(resolvedCwd);
  if (!projectRoot) {
    return {
      repositoryIdentity: `path:${resolvedCwd}`,
      relativeWorkingDirectory: '',
      projectRoot: null,
    };
  }
  let rootIdentity: string;
  try {
    rootIdentity = await fs.realpath(projectRoot);
  } catch {
    rootIdentity = path.resolve(projectRoot);
  }
  const commonDir = await resolveGitCommonDir(projectRoot);
  const repositoryIdentity = commonDir
    ? `git:${commonDir}`
    : `root:${rootIdentity}`;
  const relative = path.relative(projectRoot, resolvedCwd);
  const relativeWorkingDirectory =
    relative.length === 0 ? '' : relative.split(path.sep).join('/');
  return {
    repositoryIdentity,
    relativeWorkingDirectory,
    projectRoot,
  };
}

export function buildHierarchicalMemoryCacheKey(
  input: HierarchicalMemoryCacheKeyInput,
): string {
  const resolvedCwd = path.resolve(input.currentWorkingDirectory);
  const repositoryIdentity = input.repositoryIdentity ?? `path:${resolvedCwd}`;
  const relativeWorkingDirectory = input.relativeWorkingDirectory ?? '';
  const hasIncludeDirectories = input.includeDirectories.some(Boolean);
  return JSON.stringify({
    global: {
      home: path.resolve(input.userHomePath),
      globalQwenDir: path.resolve(input.globalQwenDir),
      trust: input.folderTrust,
      explicitOnly: input.explicitOnly,
      importFormat: input.importFormat,
      ruleExcludes: input.contextRuleExcludes,
      extContext: input.extensionContextFilePaths.map((p) => path.resolve(p)),
      extRules: input.extensionRuleSources.map((s) => [
        s.name,
        path.resolve(s.dir),
      ]),
      memoryFilenames: input.memoryFilenames,
    },
    repo: {
      identity: repositoryIdentity,
      relativeCwd: relativeWorkingDirectory,
      // Included directories can live outside the checkout and render
      // cwd-relative markers, so checkouts must not share a snapshot for them.
      ...(hasIncludeDirectories ? { cwd: resolvedCwd } : {}),
    },
    includeDirs: input.includeDirectories.map((d) =>
      d ? path.resolve(d) : '',
    ),
  });
}

function relativeInsideRoot(root: string, target: string): string | undefined {
  const rel = path.relative(root, target);
  if (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  ) {
    return rel;
  }
  return undefined;
}

function isRulesDirectoryPath(repoRelativePath: string): boolean {
  return repoRelativePath.split(/[\\/]/).includes('rules');
}

function hashContent(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

async function computeRepoPathSignature(
  targetPath: string,
  fingerprint: PathFingerprint,
  repoRelativePath: string,
): Promise<RepoPathSignature> {
  if (!fingerprint.exists) {
    return { kind: 'missing' };
  }
  if (fingerprint.isDirectory) {
    if (!isRulesDirectoryPath(repoRelativePath)) {
      return { kind: 'directory' };
    }
    try {
      const entries = await fs.readdir(targetPath);
      entries.sort();
      return {
        kind: 'directory',
        entriesHash: hashContent(entries.join('\0')),
      };
    } catch {
      return { kind: 'other' };
    }
  }
  try {
    const content = await fs.readFile(targetPath);
    return { kind: 'file', contentHash: hashContent(content) };
  } catch {
    return { kind: 'other' };
  }
}

function isUnenumeratedDirectory(signature: RepoPathSignature): boolean {
  return signature.kind === 'directory' && signature.entriesHash === undefined;
}

function repoPathSignaturesMatch(
  expected: RepoPathSignature,
  actual: RepoPathSignature,
): boolean {
  if (expected.kind === 'other' || actual.kind === 'other') return false;
  if (expected.kind !== actual.kind) {
    // Non-rules directories such as `<repo>/.qwen` can exist solely to host
    // `.qwen/worktrees/` in the primary checkout while remaining absent in a
    // linked worktree; concrete files and rules directories have their own
    // watched entries with file/entries hashes.
    return (
      (isUnenumeratedDirectory(expected) && actual.kind === 'missing') ||
      (expected.kind === 'missing' && isUnenumeratedDirectory(actual))
    );
  }
  if (expected.kind === 'file' && actual.kind === 'file') {
    return expected.contentHash === actual.contentHash;
  }
  if (expected.kind === 'directory' && actual.kind === 'directory') {
    return expected.entriesHash === actual.entriesHash;
  }
  return true;
}

function remapPathWithinRoot(
  candidate: string,
  fromRoot: string,
  toRoot: string,
): string {
  if (!path.isAbsolute(candidate)) return candidate;
  const rel = relativeInsideRoot(fromRoot, candidate);
  if (rel === undefined) return candidate;
  return rel === '' ? toRoot : path.join(toRoot, rel);
}

export interface HierarchicalMemoryLookupContext {
  /** Current checkout's project root; absent keeps exact-path validation. */
  projectRoot: string | null;
  /** Current working directory for remapping external relative display paths. */
  currentWorkingDirectory?: string;
}

function remapSnapshotForCheckout(
  payload: HierarchicalMemorySnapshotPayload,
  notifications: readonly InstructionsLoadedNotification[],
  watchedPaths: readonly WatchedPathEntry[],
  fromRoot: string,
  toRoot: string,
  originCwd?: string,
  currentCwd?: string,
): {
  payload: HierarchicalMemorySnapshotPayload;
  notifications: InstructionsLoadedNotification[];
} {
  let memoryContent = payload.memoryContent;
  const relativeRemaps = new Map<string, string>();
  if (originCwd !== undefined && currentCwd !== undefined) {
    const resolvedOriginCwd = path.resolve(originCwd);
    const resolvedCurrentCwd = path.resolve(currentCwd);
    if (resolvedOriginCwd !== resolvedCurrentCwd) {
      for (const entry of watchedPaths) {
        if (
          entry.repoRelativePath !== undefined ||
          !entry.fingerprint.exists ||
          entry.fingerprint.isDirectory
        ) {
          continue;
        }
        const oldRel = stripAnsiAndControl(
          path.relative(resolvedOriginCwd, entry.path),
        );
        const newRel = stripAnsiAndControl(
          path.relative(resolvedCurrentCwd, entry.path),
        );
        if (oldRel && newRel && oldRel !== newRel) {
          relativeRemaps.set(oldRel, newRel);
        }
      }
      if (relativeRemaps.size > 0 && memoryContent) {
        memoryContent = memoryContent.replace(
          /--- (End of )?Context from: ([^\r\n]+) ---/g,
          (match, endPrefix: string | undefined, rel: string) => {
            const remapped = relativeRemaps.get(rel);
            if (remapped === undefined) return match;
            return `--- ${endPrefix ?? ''}Context from: ${remapped} ---`;
          },
        );
      }
    }
  }
  return {
    payload: {
      ...payload,
      memoryContent,
      contextFilePaths: payload.contextFilePaths.map((entryPath) => {
        const remappedAbs = remapPathWithinRoot(entryPath, fromRoot, toRoot);
        if (remappedAbs !== entryPath) return remappedAbs;
        return relativeRemaps.get(entryPath) ?? entryPath;
      }),
      projectRoot: toRoot,
      conditionalRules: payload.conditionalRules.map((rule) => ({
        ...rule,
        filePath: remapPathWithinRoot(rule.filePath, fromRoot, toRoot),
        ...(rule.paths ? { paths: [...rule.paths] } : {}),
      })),
      ...(payload.ignoredExtensionRules
        ? { ignoredExtensionRules: [...payload.ignoredExtensionRules] }
        : {}),
    },
    notifications: notifications.map((notification) => ({
      ...notification,
      filePath: remapPathWithinRoot(notification.filePath, fromRoot, toRoot),
      ...(notification.triggerFilePath !== undefined
        ? {
            triggerFilePath: remapPathWithinRoot(
              notification.triggerFilePath,
              fromRoot,
              toRoot,
            ),
          }
        : {}),
      ...(notification.parentFilePath !== undefined
        ? {
            parentFilePath: remapPathWithinRoot(
              notification.parentFilePath,
              fromRoot,
              toRoot,
            ),
          }
        : {}),
    })),
  };
}

export async function lookupHierarchicalMemorySnapshot(
  cacheKey: string,
  nowMs: number = Date.now(),
  context?: HierarchicalMemoryLookupContext,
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
  const originRoot = path.resolve(
    record.checkoutRoot ?? record.payload.projectRoot,
  );
  const currentRoot =
    context?.projectRoot !== null && context?.projectRoot !== undefined
      ? path.resolve(context.projectRoot)
      : originRoot;
  const crossCheckout = currentRoot !== originRoot;
  try {
    if (crossCheckout) {
      const results = await Promise.all(
        record.watchedPaths.map(async (entry) => {
          if (entry.repoRelativePath !== undefined) {
            if (!entry.repoSignature) return false;
            const mapped =
              entry.repoRelativePath === ''
                ? currentRoot
                : path.join(currentRoot, entry.repoRelativePath);
            const actual = await statPathFingerprint(mapped);
            const signature = await computeRepoPathSignature(
              mapped,
              actual,
              entry.repoRelativePath,
            );
            return repoPathSignaturesMatch(entry.repoSignature, signature);
          }
          const actual = await statPathFingerprint(entry.path);
          if (!fingerprintsMatch(entry.fingerprint, actual)) return false;
          if (actual.exists && isStatRacy(actual, nowMs)) return false;
          return true;
        }),
      );
      if (results.some((ok) => !ok)) {
        hierarchicalMemoryCache.delete(cacheKey);
        return undefined;
      }
    } else {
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
  if (crossCheckout) {
    return remapSnapshotForCheckout(
      record.payload,
      record.notifications,
      record.watchedPaths,
      originRoot,
      currentRoot,
      record.originWorkingDirectory,
      context?.currentWorkingDirectory,
    );
  }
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
  originWorkingDirectory?: string,
): Promise<boolean> {
  if (watchedPathCandidates.size > HIERARCHICAL_MAX_WATCHED_PATHS) {
    return false;
  }
  const uniquePaths = Array.from(watchedPathCandidates);
  const checkoutRoot = path.resolve(payload.projectRoot);
  try {
    const fingerprints = await Promise.all(
      uniquePaths.map((p) => statPathFingerprint(p)),
    );
    const watchedPaths: WatchedPathEntry[] = [];
    const repoRelativePaths: Array<string | undefined> = [];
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
      const repoRelativePath = relativeInsideRoot(
        checkoutRoot,
        uniquePaths[i]!,
      );
      repoRelativePaths.push(repoRelativePath);
      watchedPaths.push({
        path: uniquePaths[i]!,
        fingerprint: fp,
        ...(repoRelativePath !== undefined ? { repoRelativePath } : {}),
      });
    }
    const repoSignatures = await Promise.all(
      uniquePaths.map(async (p, i) => {
        const repoRelativePath = repoRelativePaths[i];
        if (repoRelativePath === undefined) return undefined;
        return computeRepoPathSignature(p, fingerprints[i]!, repoRelativePath);
      }),
    );
    for (let i = 0; i < watchedPaths.length; i++) {
      const signature = repoSignatures[i];
      if (signature !== undefined) {
        watchedPaths[i]!.repoSignature = signature;
      }
    }
    setLru(
      hierarchicalMemoryCache,
      cacheKey,
      {
        watchedPaths,
        checkoutRoot,
        ...(originWorkingDirectory !== undefined
          ? { originWorkingDirectory: path.resolve(originWorkingDirectory) }
          : {}),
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
