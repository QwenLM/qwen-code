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
  getWorkspaceProjectMemoryRoot,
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
  const root = getAutoMemoryRoot(projectRoot, owner);
  const anchor = getMemoryRootTrustedAnchor(root, owner);
  const trustedRoot = await resolveTrustedMemoryRoot(root, anchor);
  const readCurrent = async () => {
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
  // (no cursor exists until the first scaffold or topic write) defers to the
  // pre-injective key. Reading the guarded root first keeps an unreadable
  // entry failing closed instead of falling back.
  if (process.env['QWEN_CODE_MEMORY_LOCAL'] !== '1') {
    const current = await readCurrent();
    if (current?.content) return current;
    if (!(await currentRootIsUnwritten(projectRoot, owner))) return current;
    const legacy = await findLegacyProjectMemoryIndex(
      owner?.cwd ?? projectRoot,
      owner?.memoryBaseDir ?? getMemoryBaseDir(),
    );
    // Empty rather than the legacy text: `AutoMemoryIndexRead` carries one
    // file's content, and every consumer renders it under the current root,
    // where the entries it describes do not resolve.
    return legacy ? { content: '', stats: legacy.stats } : current;
  }
  return readCurrent();
}

/**
 * True when nothing has been written under the injective key yet, so any
 * memories are only in the pre-injective directory. The cursor settles it,
 * except in the one case where time-out-of-order corrupts it: a project
 * scaffolded this session by `migrate-worktree` keeps memories moved in from
 * a checkout whose cursor predates the scaffold, and its own empty index.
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
 * Detects a memory index written under the pre-injective `sanitizeCwd` key.
 * A hit is a signal, never content: the directory is shared by every project
 * whose paths sanitize alike, holds no record of who wrote it, and its topic
 * files are resolved by consumers under the current root, so an index served
 * from it would list pointers that do not resolve. Callers therefore only use
 * this to avoid reporting "no memory" for a project whose memories are intact
 * but stranded, and point at `migrate-worktree <old checkout>` to move them.
 */
async function findLegacyProjectMemoryIndex(
  projectRoot: string,
  memoryBaseDir: string,
): Promise<{ directory: string; stats: Stats } | null> {
  const legacy = getLegacyWorkspaceProjectMemoryRoot(
    projectRoot,
    memoryBaseDir,
  );
  if (!legacy) return null;
  // Unresolved, like every other trusted anchor: the containment check is
  // lexical, so a base dir reached through a symlink must compare as spelled.
  const trustedRoot = await resolveTrustedMemoryRoot(legacy, memoryBaseDir);
  if (!trustedRoot) return null;
  // The legacy directory is a whole-library check, not a single trusted file:
  // an unreadable subdirectory there must not be mistaken for "no memory" when
  // the index beside it still points at topics.
  const entries = await autoMemoryIndexHasEntries(legacy, memoryBaseDir);
  if (!entries) return null;
  const stats = await fs
    .lstat(path.join(trustedRoot, AUTO_MEMORY_INDEX_FILENAME))
    .catch(() => undefined);
  if (!stats) return null;
  debugLogger.info(
    `Found project memory for ${projectRoot} in its pre-injective legacy directory ${legacy}; /memory migrate-worktree <old checkout path> moves it to ${getWorkspaceProjectMemoryRoot(projectRoot, memoryBaseDir)}.`,
  );
  return { directory: trustedRoot, stats };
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
