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
import {
  rebuildProjectMemoryIndexLocked,
  recoverProjectMemoryIndex,
} from './indexer.js';
import {
  readProjectMemoryCursor,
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
import {
  listTrustedMemoryMarkdownFiles,
  resolveTrustedMemoryRoot,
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
  // is worse than serving an empty section. Only a root that was never written
  // (no cursor exists until the first scaffold or topic write) imports the
  // pre-injective key. Reading the guarded root first keeps an unreadable
  // entry failing closed instead of falling back.
  if (process.env['QWEN_CODE_MEMORY_LOCAL'] !== '1') {
    const current = await readRoot();
    if (current?.content) return current;
    if (!(await currentRootIsUnwritten(projectRoot, owner))) return current;
    // The import may create the root that did not exist when this read
    // resolved it, so the index is read again from a fresh resolution.
    if (await importLegacyProjectMemory(projectRoot, owner)) {
      return readRoot();
    }
    return current;
  }
  return readRoot();
}

/**
 * True when nothing has been written under the injective key yet, so any
 * memories are only in the pre-injective directory. The cursor settles it, and
 * so does an import this root recorded: a project scaffolded by the import
 * starts its cursor later than its `meta.json`, and reading its own index again
 * would otherwise import the shared legacy directory on every read.
 */
async function currentRootIsUnwritten(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): Promise<boolean> {
  const root = getAutoMemoryRoot(projectRoot, owner);
  const cursor = await readProjectMemoryCursor(root, owner).catch(() => null);
  if (!cursor) return true;
  const metadata = await readProjectMemoryMetadata(projectRoot, owner).catch(
    () => undefined,
  );
  return (
    !metadata ||
    (cursor.updatedAt < metadata.createdAt &&
      (await autoMemoryIndexHasEntries(
        root,
        getMemoryRootTrustedAnchor(root, owner),
      )))
  );
}

/**
 * True when `root` holds at least one topic file. An index reading as empty
 * cannot say whether the project was never written or the user deleted its
 * last topic, but the topic files can: serving an index from the pre-injective
 * key for the former, and resurrecting for the latter, both depend on it.
 */
async function autoMemoryIndexHasEntries(
  root: string,
  anchor: string,
): Promise<boolean> {
  return (await listTrustedMemoryMarkdownFiles(root, anchor, '')).some(
    (file) => path.basename(file.relativePath) !== AUTO_MEMORY_INDEX_FILENAME,
  );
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
  // The base dir as spelled, like every other trusted anchor: the containment
  // check is lexical, so a base reached through a symlink must compare as such.
  if (!(await resolveTrustedMemoryRoot(legacy, memoryBaseDir))) return false;
  // A whole-library read: an unreadable subdirectory there must not hide the
  // topics beside it. Topics live under their kind directory (`user/`,
  // `feedback/`, `project/`, `reference/`, protected `pinned/`), which is the
  // layer the recursive index scan and the subpath sandbox boundary resolve, so
  // the walk's relative path is preserved rather than flattened (R3-1).
  const topics = await listTrustedMemoryMarkdownFiles(
    legacy,
    memoryBaseDir,
    '',
  ).catch((error: unknown) => {
    debugLogger.warn(
      'Failed to read the pre-injective memory directory:',
      error,
    );
    return [];
  });
  const imports = topics.filter(
    (file) => path.basename(file.relativePath) !== AUTO_MEMORY_INDEX_FILENAME,
  );
  if (imports.length === 0) return false;
  const root = getAutoMemoryRoot(projectRoot, owner);
  // Its index cannot be trusted, but the topics are the only copy, so they are
  // copied and the index is rebuilt from what landed in the current root.
  await fs.mkdir(root, { recursive: true });
  await withProjectMemoryCommit(
    root,
    async () => {
      for (const topic of imports) {
        try {
          const destination = path.join(root, topic.relativePath);
          // `COPYFILE_EXCL` keeps a topic the project already wrote under this
          // key; the next scan reads every topic either way.
          await fs.mkdir(path.dirname(destination), { recursive: true });
          await fs.copyFile(
            topic.resolvedPath,
            destination,
            fs.constants.COPYFILE_EXCL,
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
      // `meta.json` marks this root as the project's own, which is what stops
      // the shared legacy directory being imported again on the next read.
      const metadataFile = path.join(
        path.dirname(root),
        AUTO_MEMORY_METADATA_FILENAME,
      );
      await fs
        .lstat(metadataFile)
        .catch(async (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
          await atomicWriteFile(
            metadataFile,
            `${JSON.stringify(createDefaultAutoMemoryMetadata(), null, 2)}\n`,
            { encoding: 'utf-8', noFollow: true },
          );
        });
      await rebuildProjectMemoryIndexLocked(root, owner);
    },
    owner,
  );
  // The cursor says this root is the project's from then on: `updatedAt` no
  // longer predates the scaffold, so the shared legacy directory is not
  // imported again on the next read.
  await writeProjectMemoryCursorLocked(
    root,
    (await readProjectMemoryCursor(root, owner)) ??
      createDefaultAutoMemoryExtractCursor(),
  );
  debugLogger.info(
    `Imported project memory for ${projectRoot} from its pre-injective legacy directory ${legacy}; /memory migrate-worktree <old checkout path> retires it.`,
  );
  return true;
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
