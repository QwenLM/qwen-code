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

export async function readAutoMemoryIndexWithStats(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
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
    if (await legacyImportRecorded(projectRoot, owner)) return current;
    const imported = await importLegacyProjectMemory(projectRoot, owner).catch(
      (error: unknown) => {
        // A read must not fail because the import could not write (read-only
        // memory base, lock exhaustion): degrade to the read-only result.
        debugLogger.warn(
          'Failed to import pre-injective project memory:',
          error,
        );
        return false;
      },
    );
    // The import may have created the root that did not exist when this read
    // resolved it, so the index is read again from a fresh resolution.
    return imported ? readRoot() : current;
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

/**
 * Copies the topics written under the pre-injective `sanitizeCwd` key into the
 * current root, so an upgraded project keeps recalling them and every consumer
 * (prompt, recall, forget, status, the sandbox write boundary) keeps reading
 * one directory. Returns true when anything was imported.
 *
 * Topics only, never the legacy `MEMORY.md`: that directory is shared by every
 * project whose paths sanitize alike and records no owner, so its generated
 * index may list another project's memories, while the topics it names are the
 * only copy of this project's own. The current index is rebuilt from them, and
 * the root is marked as the project's own so the shared directory is not
 * imported again on the next read. The legacy directory is never written or
 * deleted - `migrate-worktree <old checkout>` is the explicit command that
 * retires it.
 */
async function importLegacyProjectMemory(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): Promise<boolean> {
  // Every reader resolves the root from `owner?.cwd ?? projectRoot`; the import
  // has to use that same path for BOTH ends, or a `--worktree` session gates one
  // directory and copies into another (R3-2).
  const cwd = owner?.cwd ?? projectRoot;
  const memoryBaseDir = owner?.memoryBaseDir ?? getMemoryBaseDir();
  const legacy = getLegacyWorkspaceProjectMemoryRoot(cwd, memoryBaseDir);
  if (!legacy) return false;
  const legacyStats = await fs.lstat(legacy).catch(() => null);
  // A project that never had a pre-injective directory records nothing, so a
  // fresh install does not gain state from a read.
  if (!legacyStats?.isDirectory()) return false;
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
    if (incomplete) return false;
    await withProjectMemoryCommit(
      root,
      () => recordLegacyMemoryImport(projectRoot, 'empty', owner),
      owner,
    );
    return false;
  }
  // Its index cannot be trusted, but the topics are the only copy, so they are
  // copied and the index is rebuilt from what landed in the current root.
  let copied = false;
  await withProjectMemoryCommit(
    root,
    async () => {
      // Creating the root inside the commit keeps it behind the trusted-state
      // validation: a symlinked state directory is rejected before any
      // directory is created through it.
      await fs.mkdir(root, { recursive: true });
      const trustedRoot = await resolveTrustedMemoryRoot(
        root,
        getMemoryRootTrustedAnchor(root, owner),
      );
      if (!trustedRoot) return;
      await copyLegacyTopics(imports, root, trustedRoot);
      await rebuildProjectMemoryIndexLocked(root, owner);
      // A partial copy is safe to retry (`COPYFILE_EXCL` keeps it idempotent),
      // so only a complete walk may settle the one-time import.
      if (!incomplete) {
        await recordLegacyMemoryImport(projectRoot, 'imported', owner);
      }
      copied = true;
    },
    owner,
  );
  if (!copied) return false;
  debugLogger.info(
    `Imported project memory for ${projectRoot} from its pre-injective legacy directory ${legacy}; /memory migrate-worktree <old checkout path> retires it.`,
  );
  return true;
}

/** Upper bound on the bytes a one-time import may copy. */
const MAX_LEGACY_IMPORT_BYTES = 16 * 1024 * 1024;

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
): Promise<void> {
  const candidates: Array<{ topic: TrustedMemoryFile; stats: Stats }> = [];
  for (const topic of topics) {
    const stats = await fs.stat(topic.resolvedPath).catch(() => null);
    if (stats?.isFile()) candidates.push({ topic, stats });
  }
  candidates.sort((a, b) => b.stats.mtimeMs - a.stats.mtimeMs);
  let copied = 0;
  let copiedBytes = 0;
  let skipped = 0;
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
}

/** Records the one-time import outcome inside the caller's commit. */
async function recordLegacyMemoryImport(
  projectRoot: string,
  outcome: NonNullable<AutoMemoryMetadata['legacyMemoryImport']>,
  owner?: ProjectMemoryOwner,
): Promise<void> {
  const root = getAutoMemoryRoot(projectRoot, owner);
  const metadata = await readProjectMemoryMetadata(projectRoot, owner).catch(
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return createDefaultAutoMemoryMetadata();
    },
  );
  metadata.legacyMemoryImport = outcome;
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
