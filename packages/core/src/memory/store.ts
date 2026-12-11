/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import * as path from 'node:path';
import { atomicWriteFile } from '../utils/atomicFileWrite.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { openNoFollow } from '../utils/no-follow-open.js';
import { isSubpath, realpathNearestExisting } from '../utils/paths.js';
import {
  rebuildProjectMemoryIndexLocked,
  recoverProjectMemoryIndex,
} from './indexer.js';
import {
  readProjectMemoryCursorLocked,
  readProjectMemoryMetadata,
  withProjectMemoryCommit,
  writeProjectMemoryCursorLocked,
} from './project-commit.js';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  AUTO_MEMORY_METADATA_FILENAME,
  getAutoMemoryRoot,
  getLegacyWorkspaceProjectMemoryRoot,
  getMemoryBaseDir,
  getMemoryRootTrustedAnchor,
  getUserAutoMemoryIndexPath,
  getUserAutoMemoryRoot,
  type ProjectMemoryOwner,
} from './paths.js';
import { MAX_SCANNED_MEMORY_FILES } from './structured-scan.js';
import {
  listTrustedMemoryMarkdownFiles,
  resolveTrustedMemoryRoot,
  type TrustedMemoryFile,
} from './trusted-memory-filesystem.js';
import {
  AUTO_MEMORY_SCHEMA_VERSION,
  type AutoMemoryExtractCursor,
  type AutoMemoryMetadata,
} from './types.js';

const debugLogger = createDebugLogger('AUTO_MEMORY_STORE');

export function createDefaultAutoMemoryMetadata(
  now = new Date(),
): AutoMemoryMetadata {
  const iso = now.toISOString();
  return {
    version: AUTO_MEMORY_SCHEMA_VERSION,
    createdAt: iso,
    updatedAt: iso,
  };
}

export function createDefaultAutoMemoryExtractCursor(
  now = new Date(),
): AutoMemoryExtractCursor {
  return {
    updatedAt: now.toISOString(),
  };
}

export function createDefaultAutoMemoryIndex(): string {
  return '';
}

export interface AutoMemoryIndexRead {
  content: string;
  stats: Stats;
}

export interface LegacyProjectMemoryNotice {
  kind: 'imported' | 'diverged';
  legacyRoot: string;
  currentRoot: string;
  message: string;
}

export interface LegacyProjectMemoryNoticeSlot
  extends ReadAutoMemoryIndexOptions {
  readonly current: LegacyProjectMemoryNotice | undefined;
  readonly warnings: readonly string[];
}

/**
 * Holds the latest legacy project-memory notice for a session. Clears a
 * resolved `'diverged'` notice when a subsequent check finds no divergence,
 * while preserving a one-time `'imported'` notice recorded in the same session.
 */
export function createLegacyProjectMemoryNoticeSlot(): LegacyProjectMemoryNoticeSlot {
  let current: LegacyProjectMemoryNotice | undefined;
  return {
    get current() {
      return current;
    },
    get warnings() {
      return current ? [current.message] : [];
    },
    onLegacyNotice(notice) {
      if (notice) {
        current = notice;
      } else if (current?.kind === 'diverged') {
        current = undefined;
      }
    },
  };
}

export interface ReadAutoMemoryIndexOptions {
  /**
   * Called when this read performs a one-time legacy import or inspects a
   * previously imported root for post-import legacy divergence (`null` means no
   * divergence was found).
   */
  onLegacyNotice?: (notice: LegacyProjectMemoryNotice | null) => void;
}

async function writeFileIfMissing(
  filePath: string,
  content: string,
): Promise<void> {
  try {
    await fs.writeFile(filePath, content, {
      encoding: 'utf-8',
      flag: 'wx',
    });
  } catch (error) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code !== 'EEXIST') {
      throw error;
    }
  }
}

export async function ensureAutoMemoryScaffold(
  projectRoot: string,
  now = new Date(),
  owner?: ProjectMemoryOwner,
): Promise<void> {
  const root = getAutoMemoryRoot(projectRoot, owner);
  await withProjectMemoryCommit(
    root,
    async () => {
      await fs.mkdir(root, { recursive: true });
      const metadataFile = path.join(
        path.dirname(root),
        AUTO_MEMORY_METADATA_FILENAME,
      );
      try {
        if (!(await fs.lstat(metadataFile)).isFile()) {
          throw new Error(
            `Project memory state requires a regular file: ${metadataFile}`,
          );
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await atomicWriteFile(
          metadataFile,
          `${JSON.stringify(createDefaultAutoMemoryMetadata(now), null, 2)}\n`,
          { encoding: 'utf-8', noFollow: true },
        );
      }
      if (!(await readProjectMemoryCursorLocked(root, owner))) {
        await writeProjectMemoryCursorLocked(
          root,
          createDefaultAutoMemoryExtractCursor(now),
        );
      }
      const indexExists = await fs
        .lstat(path.join(root, AUTO_MEMORY_INDEX_FILENAME))
        .then(
          () => true,
          (error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            return false;
          },
        );
      if (!indexExists) {
        await rebuildProjectMemoryIndexLocked(root, owner).catch((error) => {
          debugLogger.warn(
            'Failed to bootstrap the project memory index:',
            error,
          );
        });
      }
    },
    owner,
  );
}

export async function readAutoMemoryIndex(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): Promise<string | null> {
  return (
    (await readAutoMemoryIndexWithStats(projectRoot, owner))?.content ?? null
  );
}

async function readMemoryIndexWithStats(
  indexPath: string,
  verifyRegularFile = false,
): Promise<AutoMemoryIndexRead | null> {
  try {
    const handle = await (verifyRegularFile
      ? openNoFollow(indexPath, { nonBlocking: true })
      : fs.open(indexPath, 'r'));
    try {
      const stats = await handle.stat();
      if (verifyRegularFile && !stats.isFile()) {
        throw new Error(
          `Project memory index requires a regular file: ${indexPath}`,
        );
      }
      const content = await handle.readFile('utf-8');
      return { content, stats };
    } finally {
      await handle.close();
    }
  } catch (error) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

const LEGACY_DIVERGENCE_FALLBACK_SKEW_MS = 1000;

function formatMigrationCommandPath(dirPath: string): string {
  return /\s/.test(dirPath) ? `"${dirPath.replaceAll('"', '\\"')}"` : dirPath;
}

export async function readAutoMemoryIndexWithStats(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
  options?: ReadAutoMemoryIndexOptions,
): Promise<AutoMemoryIndexRead | null> {
  const readRoot = async () => {
    const root = getAutoMemoryRoot(projectRoot, owner);
    const trustedRoot = await resolveTrustedMemoryRoot(
      root,
      getMemoryRootTrustedAnchor(root, owner),
    );
    if (!trustedRoot) return null;
    await recoverProjectMemoryIndex(root, owner).catch((error: unknown) => {
      debugLogger.warn('Failed to repair the project memory index:', error);
    });
    return readMemoryIndexWithStats(
      path.join(trustedRoot, AUTO_MEMORY_INDEX_FILENAME),
      true,
    );
  };
  // An empty index is ambiguous on its own: the scaffold writes one, but so
  // does a project whose last topic the user deleted, and resurrecting those
  // is worse than serving an empty section. The one-time import records its
  // outcome in `meta.json`, so an empty index before that record still imports
  // the pre-injective key and an empty index after it does not. Reading the
  // guarded root first keeps an unreadable entry failing closed.
  if (process.env['QWEN_CODE_MEMORY_LOCAL'] !== '1') {
    const current = await readRoot();
    // The import is a one-time decision recorded in `meta.json`. A root that
    // was scaffolded before its first read has no record yet, so its legacy
    // topics are still imported; once recorded, an empty index is the user's
    // own state (or a finished import) and must not be resurrected.
    const metadata = await readProjectMemoryMetadata(projectRoot, owner).catch(
      () => undefined,
    );
    if (metadata?.legacyMemoryImport !== undefined) {
      if (options?.onLegacyNotice) {
        const notice = await detectLegacyProjectMemoryDivergence(
          projectRoot,
          owner,
          metadata,
        ).catch((error: unknown) => {
          debugLogger.warn(
            'Failed to check legacy project memory for divergence:',
            error,
          );
          return null;
        });
        options.onLegacyNotice(notice);
      }
      // A peer may have finished the import between `readRoot()` above and this
      // metadata read, so a miss is re-resolved instead of served stale.
      return current ?? readRoot();
    }
    const importResult = await importLegacyProjectMemory(
      projectRoot,
      owner,
    ).catch((error: unknown) => {
      // A read must not fail because the import could not write (read-only
      // memory base, lock exhaustion): degrade to the read-only result.
      debugLogger.warn('Failed to import pre-injective project memory:', error);
      return { imported: false, notice: undefined };
    });
    if (importResult.notice) {
      options?.onLegacyNotice?.(importResult.notice);
    }
    // The import may have created the root that did not exist when this read
    // resolved it, so the index is read again from a fresh resolution.
    return importResult.imported ? readRoot() : current;
  }
  return readRoot();
}

/** True once the one-time legacy import recorded its outcome in `meta.json`. */
async function legacyImportRecorded(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): Promise<boolean> {
  const metadata = await readProjectMemoryMetadata(projectRoot, owner).catch(
    () => undefined,
  );
  return metadata?.legacyMemoryImport !== undefined;
}

function buildLegacyImportNotice(
  legacyRoot: string,
  currentRoot: string,
  result: LegacyCopyResult,
): LegacyProjectMemoryNotice {
  const migrateCmd = `/memory migrate-worktree ${formatMigrationCommandPath(legacyRoot)}`;
  const summary =
    result.copied > 0
      ? result.skippedExisting > 0
        ? `Copied ${result.copied} project memory topic file(s) from legacy directory ${legacyRoot} into ${currentRoot} (${result.skippedExisting} existing file(s) in ${currentRoot} were kept).`
        : `Copied ${result.copied} project memory topic file(s) from legacy directory ${legacyRoot} into ${currentRoot}.`
      : `Found ${result.skippedExisting} legacy project memory topic file(s) in ${legacyRoot} that already existed in ${currentRoot} and were not overwritten.`;
  // A bound-skipped topic was never copied, so the legacy directory is its only
  // copy: the notice must name it and must not invite the user to delete it.
  const bounded = result.skippedBeyondBound > 0;
  const unimported = bounded
    ? ` ${result.skippedBeyondBound} topic file(s) were beyond the import bound and were not copied.`
    : '';
  const nextStep = bounded
    ? `Run "${migrateCmd}" to merge the remaining topics from the legacy directory, and keep ${legacyRoot} until then.`
    : `Run "${migrateCmd}" to merge later changes from the legacy directory, or remove ${legacyRoot} once rollback is no longer needed.`;
  return {
    kind: 'imported',
    legacyRoot,
    currentRoot,
    message:
      `${summary}${unimported} The legacy directory was left untouched as a backup; rolling back to an older version will read and write ${legacyRoot} separately and diverge from ${currentRoot}. ` +
      nextStep,
  };
}

/**
 * Inspects whether the pre-injective legacy memory directory received topic
 * writes after the one-time import into the injective root (for example after
 * a CLI rollback or a mixed-version daemon/session). Read-only and bounded.
 */
export async function detectLegacyProjectMemoryDivergence(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
  existingMetadata?: AutoMemoryMetadata,
): Promise<LegacyProjectMemoryNotice | null> {
  if (process.env['QWEN_CODE_MEMORY_LOCAL'] === '1') return null;
  const metadata =
    existingMetadata ??
    (await readProjectMemoryMetadata(projectRoot, owner).catch(
      () => undefined,
    ));
  if (metadata?.legacyMemoryImport === undefined) return null;

  const cwd = owner?.cwd ?? projectRoot;
  const memoryBaseDir = owner?.memoryBaseDir ?? getMemoryBaseDir();
  const legacy = getLegacyWorkspaceProjectMemoryRoot(cwd, memoryBaseDir);
  if (!legacy) return null;
  const legacyStats = await fs.lstat(legacy).catch(() => null);
  if (!legacyStats?.isDirectory()) return null;

  const topics = await listTrustedMemoryMarkdownFiles(
    legacy,
    memoryBaseDir,
    AUTO_MEMORY_INDEX_FILENAME,
  ).catch(() => []);
  if (topics.length === 0) return null;

  const root = getAutoMemoryRoot(projectRoot, owner);
  const importedAtMs = metadata.legacyMemoryImportedAt
    ? Date.parse(metadata.legacyMemoryImportedAt)
    : Number.NaN;
  const hasExplicitWatermark = Number.isFinite(importedAtMs);
  const fallbackBaselineMs = Date.parse(metadata.createdAt);

  let divergedCount = 0;
  for (const topic of topics.slice(0, MAX_SCANNED_MEMORY_FILES)) {
    const stats = await fs.stat(topic.resolvedPath).catch(() => null);
    if (!stats?.isFile()) continue;
    if (hasExplicitWatermark) {
      if (Math.floor(stats.mtimeMs) > importedAtMs) {
        divergedCount += 1;
      }
      continue;
    }
    const currentPath = path.join(root, topic.relativePath);
    const currentStats = await fs.lstat(currentPath).catch(() => null);
    if (currentStats?.isFile() && !currentStats.isSymbolicLink()) {
      if (
        stats.mtimeMs - currentStats.mtimeMs >
        LEGACY_DIVERGENCE_FALLBACK_SKEW_MS
      ) {
        divergedCount += 1;
      }
    } else if (
      !currentStats &&
      Number.isFinite(fallbackBaselineMs) &&
      stats.mtimeMs - fallbackBaselineMs > LEGACY_DIVERGENCE_FALLBACK_SKEW_MS
    ) {
      divergedCount += 1;
    }
  }

  if (divergedCount === 0) return null;
  const migrateCmd = `/memory migrate-worktree ${formatMigrationCommandPath(legacy)}`;
  const notice: LegacyProjectMemoryNotice = {
    kind: 'diverged',
    legacyRoot: legacy,
    currentRoot: root,
    message:
      `Legacy project memory at ${legacy} has ${divergedCount} topic file(s) modified after project memory moved to ${root} (likely written by an older version). ` +
      `The two copies have diverged; run "${migrateCmd}" to merge newer topics into the active store, or remove ${legacy} once no longer needed.`,
  };
  debugLogger.warn(notice.message);
  return notice;
}

/**
 * Advances `legacyMemoryImportedAt` after `/memory migrate-worktree` reconciles
 * the project's pre-injective legacy directory, so the divergence warning
 * clears until the legacy directory receives new writes again.
 */
export async function acknowledgeLegacyProjectMemoryReconciled(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
  watermarkMs = Date.now(),
): Promise<void> {
  if (process.env['QWEN_CODE_MEMORY_LOCAL'] === '1') return;
  const root = getAutoMemoryRoot(projectRoot, owner);
  await withProjectMemoryCommit(
    root,
    async () => {
      const existing = await readProjectMemoryMetadata(
        projectRoot,
        owner,
      ).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return undefined;
      });
      await recordLegacyMemoryImport(
        projectRoot,
        existing?.legacyMemoryImport ?? 'imported',
        owner,
        Math.ceil(watermarkMs),
      );
    },
    owner,
  );
}

/**
 * Copies the topics written under the pre-injective `sanitizeCwd` key into the
 * current root, so an upgraded project keeps recalling them and every consumer
 * (prompt, recall, forget, status, the sandbox write boundary) keeps reading
 * one directory.
 *
 * Topics only, never the legacy `MEMORY.md`: that directory is shared by every
 * project whose paths sanitize alike and records no owner, so its generated
 * index may list another project's memories, while the topics it names are the
 * only copy of this project's own. The current index is rebuilt from them, and
 * the root is marked as the project's own so the shared directory is not
 * imported again on the next read. The legacy directory is never written or
 * deleted; `/memory migrate-worktree <legacy memory dir>` merges later changes.
 */
async function importLegacyProjectMemory(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): Promise<{ imported: boolean; notice?: LegacyProjectMemoryNotice }> {
  // Every reader resolves the root from `owner?.cwd ?? projectRoot`; the import
  // has to use that same path for BOTH ends, or a `--worktree` session gates one
  // directory and copies into another (R3-2).
  const cwd = owner?.cwd ?? projectRoot;
  const memoryBaseDir = owner?.memoryBaseDir ?? getMemoryBaseDir();
  const legacy = getLegacyWorkspaceProjectMemoryRoot(cwd, memoryBaseDir);
  if (!legacy) return { imported: false };
  const legacyStats = await fs.lstat(legacy).catch(() => null);
  // A project that never had a pre-injective directory records nothing, so a
  // fresh install does not gain state from a read.
  if (!legacyStats?.isDirectory()) return { imported: false };
  // Capture the watermark before walking so concurrent writes from an older
  // version during the scan are still detected as post-import divergence.
  const scanStartedAt = Date.now();
  // A whole-library read: an unreadable subdirectory there must not hide the
  // topics beside it. An unreadable or symlinked legacy root is treated as
  // absent - it is a shared, ownerless source and must never abort the read.
  // Topics live under their kind directory (`user/`, `feedback/`, `project/`,
  // `reference/`, protected `pinned/`), which is the layer the recursive index
  // scan and the subpath sandbox boundary resolve, so the walk's relative path
  // is preserved rather than flattened (R3-1).
  // A failed or partial walk is not an empty library: recording that outcome
  // would settle the one-time decision permanently, so a later read could
  // never import topics that were merely unreadable this time.
  let incomplete = false;
  const topics = await listTrustedMemoryMarkdownFiles(
    legacy,
    memoryBaseDir,
    '',
    {
      onUnreadableDir: () => {
        incomplete = true;
      },
    },
  ).catch((error: unknown) => {
    debugLogger.warn(
      'Failed to read the pre-injective memory directory:',
      error,
    );
    incomplete = true;
    return [];
  });
  const imports = topics.filter(
    (file) => path.basename(file.relativePath) !== AUTO_MEMORY_INDEX_FILENAME,
  );
  const root = getAutoMemoryRoot(projectRoot, owner);
  if (imports.length === 0) {
    // Nothing readable to copy. Record the decision only when the walk
    // completed, so an unreadable directory is retried on the next read.
    if (incomplete) return { imported: false };
    let settledByPeer = false;
    await withProjectMemoryCommit(
      root,
      async () => {
        if (await legacyImportRecorded(projectRoot, owner)) {
          settledByPeer = true;
          return;
        }
        await recordLegacyMemoryImport(
          projectRoot,
          'empty',
          owner,
          Math.ceil(scanStartedAt),
        );
      },
      owner,
    );
    return { imported: settledByPeer };
  }
  // Its index cannot be trusted, but the topics are the only copy, so they are
  // copied and the index is rebuilt from what landed in the current root.
  let copied = false;
  let settledByPeer = false;
  let copyResult: LegacyCopyResult | undefined;
  await withProjectMemoryCommit(
    root,
    async () => {
      if (await legacyImportRecorded(projectRoot, owner)) {
        settledByPeer = true;
        return;
      }
      // Creating the root inside the commit keeps it behind the trusted-state
      // validation: a symlinked state directory is rejected before any
      // directory is created through it.
      await fs.mkdir(root, { recursive: true });
      const trustedRoot = await resolveTrustedMemoryRoot(
        root,
        getMemoryRootTrustedAnchor(root, owner),
      );
      if (!trustedRoot) return;
      copyResult = await copyLegacyTopics(imports, root, trustedRoot);
      await rebuildProjectMemoryIndexLocked(root, owner);
      // A partial copy is safe to retry (`COPYFILE_EXCL` keeps it idempotent),
      // so only a complete walk may settle the one-time import.
      if (!incomplete) {
        const watermarkMs = Math.ceil(
          Math.max(scanStartedAt, copyResult.maxSourceMtimeMs),
        );
        await recordLegacyMemoryImport(
          projectRoot,
          'imported',
          owner,
          watermarkMs,
        );
      }
      copied = true;
    },
    owner,
  );
  if (!copied || !copyResult) return { imported: settledByPeer };
  const notice =
    copyResult.copied > 0 || copyResult.skippedExisting > 0
      ? buildLegacyImportNotice(legacy, root, copyResult)
      : undefined;
  if (notice) {
    debugLogger.info(notice.message);
  }
  return { imported: true, notice };
}

/** Upper bound on the bytes a one-time import may copy. */
const MAX_LEGACY_IMPORT_BYTES = 16 * 1024 * 1024;

interface LegacyCopyResult {
  copied: number;
  skippedExisting: number;
  /** Topics the import bound left behind; the legacy directory is their only copy. */
  skippedBeyondBound: number;
  maxSourceMtimeMs: number;
}

/**
 * Copies each pre-injective topic into the current root. A kind directory that
 * a symlink already relocated outside the root is skipped: every canonical
 * write path rejects that shape, so an import must not accept it.
 * `COPYFILE_EXCL` keeps a topic the project already wrote under this key.
 *
 * The legacy key is lossy, so its directory may hold a sibling's whole library
 * on a path that runs for every prompt. The copy is bounded to the index's own
 * file cap, newest first, so the bound cannot evict a topic the index would
 * keep; skipped entries are logged instead of copied silently.
 */
async function copyLegacyTopics(
  topics: TrustedMemoryFile[],
  root: string,
  trustedRoot: string,
): Promise<LegacyCopyResult> {
  const candidates: Array<{ topic: TrustedMemoryFile; stats: Stats }> = [];
  let maxSourceMtimeMs = 0;
  for (const topic of topics) {
    const stats = await fs.stat(topic.resolvedPath).catch(() => null);
    if (stats?.isFile()) {
      candidates.push({ topic, stats });
      if (stats.mtimeMs > maxSourceMtimeMs) {
        maxSourceMtimeMs = stats.mtimeMs;
      }
    }
  }
  candidates.sort((a, b) => b.stats.mtimeMs - a.stats.mtimeMs);
  let copied = 0;
  let copiedBytes = 0;
  let skipped = 0;
  let skippedExisting = 0;
  for (const { topic, stats } of candidates) {
    if (
      copied >= MAX_SCANNED_MEMORY_FILES ||
      stats.size > MAX_LEGACY_IMPORT_BYTES - copiedBytes
    ) {
      skipped += 1;
      continue;
    }
    const destination = path.join(root, topic.relativePath);
    const destinationDir = path.dirname(destination);
    if (!isSubpath(trustedRoot, realpathNearestExisting(destinationDir))) {
      debugLogger.warn(
        `Skipped importing a topic that escapes the memory root: ${topic.relativePath}`,
      );
      continue;
    }
    await fs.mkdir(destinationDir, { recursive: true });
    try {
      await fs.copyFile(
        topic.resolvedPath,
        destination,
        fs.constants.COPYFILE_EXCL,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      skippedExisting += 1;
      continue;
    }
    // `copyFile` stamps the destination with "now", but the index sorts by
    // mtime: an imported pre-upgrade topic would outrank what the project
    // wrote after upgrading. Keep the source's own timestamp; a filesystem
    // that refuses it must not abort an otherwise complete import.
    await fs
      .utimes(destination, stats.atime, stats.mtime)
      .catch((error: unknown) => {
        debugLogger.warn(
          `Failed to preserve the timestamp of an imported topic: ${topic.relativePath}`,
          error,
        );
      });
    copied += 1;
    copiedBytes += stats.size;
  }
  if (skipped > 0) {
    debugLogger.warn(
      `Skipped ${skipped} pre-injective memory topic(s) beyond the import bound (${MAX_SCANNED_MEMORY_FILES} files or ${MAX_LEGACY_IMPORT_BYTES} bytes).`,
    );
  }
  return {
    copied,
    skippedExisting,
    skippedBeyondBound: skipped,
    maxSourceMtimeMs,
  };
}

/** Records the one-time import outcome inside the caller's commit. */
async function recordLegacyMemoryImport(
  projectRoot: string,
  outcome: NonNullable<AutoMemoryMetadata['legacyMemoryImport']>,
  owner?: ProjectMemoryOwner,
  watermarkMs?: number,
): Promise<void> {
  const root = getAutoMemoryRoot(projectRoot, owner);
  const metadata = await readProjectMemoryMetadata(projectRoot, owner).catch(
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return createDefaultAutoMemoryMetadata();
    },
  );
  metadata.legacyMemoryImport = outcome;
  if (watermarkMs !== undefined && Number.isFinite(watermarkMs)) {
    const existingMs = metadata.legacyMemoryImportedAt
      ? Date.parse(metadata.legacyMemoryImportedAt)
      : Number.NaN;
    const nextMs = Number.isFinite(existingMs)
      ? Math.max(existingMs, watermarkMs)
      : watermarkMs;
    metadata.legacyMemoryImportedAt = new Date(nextMs).toISOString();
  }
  await atomicWriteFile(
    path.join(path.dirname(root), AUTO_MEMORY_METADATA_FILENAME),
    `${JSON.stringify(metadata, null, 2)}\n`,
    { encoding: 'utf-8', noFollow: true },
  );
}

/**
 * Ensure the user-level (cross-project) auto-memory dir + empty index exist.
 * Unlike the per-project scaffold, this does NOT seed meta.json or
 * extract-cursor.json — user memory has no per-project state to track.
 */
export async function ensureUserAutoMemoryScaffold(): Promise<void> {
  await fs.mkdir(getUserAutoMemoryRoot(), { recursive: true });
  await writeFileIfMissing(
    getUserAutoMemoryIndexPath(),
    createDefaultAutoMemoryIndex(),
  );
}

export async function readUserAutoMemoryIndex(): Promise<string | null> {
  try {
    return await fs.readFile(getUserAutoMemoryIndexPath(), 'utf-8');
  } catch (error) {
    const nodeError = error as NodeJS.ErrnoException;
    if (nodeError.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

export async function readUserAutoMemoryIndexWithStats(): Promise<AutoMemoryIndexRead | null> {
  return readMemoryIndexWithStats(getUserAutoMemoryIndexPath());
}

export { AUTO_MEMORY_INDEX_FILENAME };
