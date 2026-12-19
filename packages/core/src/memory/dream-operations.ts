/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { validateStructuredAutoMemoryDocument } from './scan.js';
import {
  AUTO_MEMORY_ARCHIVE_DIRNAME,
  AUTO_MEMORY_INDEX_FILENAME,
  AUTO_MEMORY_PINNED_DIRNAME,
} from './paths.js';

export const DREAM_OPERATIONS_FILENAME = '.dream-operations.json';

interface DedupeOperation {
  type: 'dedupe';
  sources: string[];
  target: string;
}

interface SplitOperation {
  type: 'split';
  source: string;
  targets: string[];
}

type DreamOperation = DedupeOperation | SplitOperation;

interface DreamOperationsManifest {
  version: 1;
  delete: string[];
  archive?: string[];
  operations: DreamOperation[];
}

export interface AppliedDreamOperations {
  deletedPaths: string[];
  archivedPaths: string[];
  dedupedEntries: number;
  splitEntries: number;
  archivedEntries: number;
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

function parseManifest(value: unknown): DreamOperationsManifest {
  if (!value || typeof value !== 'object') {
    throw new Error('Dream operations manifest must be an object.');
  }
  const record = value as Record<string, unknown>;
  if (
    record['version'] !== 1 ||
    !isStringArray(record['delete']) ||
    (record['archive'] !== undefined && !isStringArray(record['archive'])) ||
    !Array.isArray(record['operations'])
  ) {
    throw new Error('Dream operations manifest has an invalid schema.');
  }

  const operations: DreamOperation[] = record['operations'].map((item) => {
    if (!item || typeof item !== 'object') {
      throw new Error('Dream operation must be an object.');
    }
    const operation = item as Record<string, unknown>;
    if (
      operation['type'] === 'dedupe' &&
      isStringArray(operation['sources']) &&
      operation['sources'].length > 0 &&
      typeof operation['target'] === 'string'
    ) {
      return {
        type: 'dedupe',
        sources: operation['sources'],
        target: operation['target'],
      };
    }
    if (
      operation['type'] === 'split' &&
      typeof operation['source'] === 'string' &&
      isStringArray(operation['targets']) &&
      operation['targets'].length >= 2
    ) {
      return {
        type: 'split',
        source: operation['source'],
        targets: operation['targets'],
      };
    }
    throw new Error('Dream operation has an invalid schema.');
  });

  return {
    version: 1,
    delete: record['delete'],
    ...(record['archive'] !== undefined
      ? { archive: record['archive'] as string[] }
      : {}),
    operations,
  };
}

function normalizeRelativeMarkdownPath(value: string): string {
  const normalized = value.replaceAll('\\', '/');
  const canonical = path.posix.normalize(normalized);
  const protectedPath = canonical.toLowerCase();
  const topLevelDir = protectedPath.split('/')[0];
  if (
    normalized.length === 0 ||
    path.posix.isAbsolute(normalized) ||
    normalized.split('/').includes('..') ||
    topLevelDir === AUTO_MEMORY_PINNED_DIRNAME.toLowerCase() ||
    topLevelDir === AUTO_MEMORY_ARCHIVE_DIRNAME.toLowerCase() ||
    path.posix.basename(protectedPath) ===
      AUTO_MEMORY_INDEX_FILENAME.toLowerCase() ||
    !normalized.endsWith('.md')
  ) {
    throw new Error(`Dream operation contains an unsafe path: ${value}`);
  }
  return canonical;
}

function isWithinRoot(filePath: string, root: string): boolean {
  const relative = path.relative(root, filePath);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

async function resolveExistingFile(
  memoryRoot: string,
  relativePath: string,
): Promise<string> {
  const realRoot = await fs.realpath(memoryRoot);
  let literalFile = realRoot;
  for (const segment of relativePath.split('/')) {
    literalFile = path.join(literalFile, segment);
    const stats = await fs.lstat(literalFile);
    if (stats.isSymbolicLink()) {
      throw new Error(`Dream operation cannot use symlinks: ${relativePath}`);
    }
  }

  const realFile = await fs.realpath(literalFile);
  if (!isWithinRoot(realFile, realRoot)) {
    throw new Error(`Dream operation escapes memory root: ${relativePath}`);
  }
  const stats = await fs.lstat(realFile);
  if (!stats.isFile()) {
    throw new Error(`Dream operation path is not a file: ${relativePath}`);
  }
  return realFile;
}

async function validateTarget(
  filePath: string,
  relativePath: string,
): Promise<string> {
  const content = await fs.readFile(filePath, 'utf-8');
  if (!validateStructuredAutoMemoryDocument(content).valid) {
    throw new Error(`Dream target is not a valid memory: ${relativePath}`);
  }
  return content;
}

async function removeArchiveBackup(backupPath: string, archiveRoot: string) {
  // A parent may have been replaced while the pre-delete callback ran.
  const resolved = await fs.realpath(backupPath).catch(() => undefined);
  if (resolved === backupPath && isWithinRoot(resolved, archiveRoot)) {
    await fs.unlink(backupPath).catch(() => {});
  }
}

async function ensureSafeArchiveDirectory(
  realRoot: string,
  relativeDirSegments: readonly string[],
): Promise<string> {
  let current = realRoot;
  for (const segment of [AUTO_MEMORY_ARCHIVE_DIRNAME, ...relativeDirSegments]) {
    if (!segment || segment === '.') continue;
    current = path.join(current, segment);
    try {
      await fs.mkdir(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const stats = await fs.lstat(current);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(
        `Dream archive directory cannot use symlinks or non-directories: ${segment}`,
      );
    }
    const resolved = await fs.realpath(current);
    if (!isWithinRoot(resolved, realRoot)) {
      throw new Error(
        `Dream archive directory escapes memory root: ${segment}`,
      );
    }
  }
  return fs.realpath(current);
}

async function createExclusiveArchiveBackup(
  realRoot: string,
  relativePath: string,
  content: string,
): Promise<{ backupPath: string; archiveRoot: string }> {
  const dirPart = path.posix.dirname(relativePath);
  const dirSegments = dirPart === '.' ? [] : dirPart.split('/');
  const archiveRoot = await ensureSafeArchiveDirectory(realRoot, []);
  const targetDir = await ensureSafeArchiveDirectory(realRoot, dirSegments);
  const basename = path.posix.basename(relativePath);
  const ext = path.posix.extname(basename);
  const stem = ext ? basename.slice(0, -ext.length) : basename;

  for (let attempt = 0; attempt < 16; attempt++) {
    const fileName =
      attempt === 0
        ? basename
        : `${stem}-${Date.now()}-${randomBytes(4).toString('hex')}${ext}`;
    const candidatePath = path.join(targetDir, fileName);
    let handle: fs.FileHandle | undefined;
    let createdCandidate = false;
    try {
      handle = await fs.open(candidatePath, 'wx');
      createdCandidate = true;
      await handle.writeFile(content, 'utf-8');
      await handle.sync();
      await handle.close();
      handle = undefined;
    } catch (error) {
      await handle?.close().catch(() => {});
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        continue;
      }
      // A write or sync failure after the exclusive create must not leave a
      // partial file that a later recovery reads as a valid backup.
      if (createdCandidate)
        await removeArchiveBackup(candidatePath, archiveRoot);
      throw error;
    }
    const stats = await fs.lstat(candidatePath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(
        `Dream archive backup is not a regular file: ${relativePath}`,
      );
    }
    const resolvedBackup = await fs.realpath(candidatePath);
    if (!isWithinRoot(resolvedBackup, archiveRoot)) {
      throw new Error(
        `Dream archive backup escapes archive directory: ${relativePath}`,
      );
    }
    return { backupPath: resolvedBackup, archiveRoot };
  }
  throw new Error(
    `Failed to allocate unique archive path for ${relativePath}.`,
  );
}

export async function applyDreamOperations(
  memoryRoot: string,
  beforeSnapshot: ReadonlyMap<string, { readonly content: string }>,
  abortSignal?: AbortSignal,
  beforeDelete?: () => Promise<void>,
): Promise<AppliedDreamOperations> {
  const manifestPath = path.join(memoryRoot, DREAM_OPERATIONS_FILENAME);
  let raw: string;
  try {
    raw = await fs.readFile(manifestPath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        deletedPaths: [],
        archivedPaths: [],
        dedupedEntries: 0,
        splitEntries: 0,
        archivedEntries: 0,
      };
    }
    throw error;
  }

  const createdBackups = new Map<
    string,
    { backupPath: string; archiveRoot: string }
  >();
  try {
    const manifest = parseManifest(JSON.parse(raw) as unknown);
    const realRoot = await fs.realpath(memoryRoot);
    const deletePaths = manifest.delete.map(normalizeRelativeMarkdownPath);
    const archivePaths = (manifest.archive ?? []).map(
      normalizeRelativeMarkdownPath,
    );
    if (
      deletePaths.some((relativePath) => !beforeSnapshot.has(relativePath)) ||
      archivePaths.some((relativePath) => !beforeSnapshot.has(relativePath))
    ) {
      throw new Error(
        'Dream operations can only delete files from the pre-dream snapshot.',
      );
    }
    const resolvedDeletes = await Promise.all(
      deletePaths.map(async (relativePath) => ({
        relativePath,
        filePath: await resolveExistingFile(memoryRoot, relativePath),
      })),
    );
    const resolvedArchives = await Promise.all(
      archivePaths.map(async (relativePath) => ({
        relativePath,
        filePath: await resolveExistingFile(memoryRoot, relativePath),
      })),
    );
    const deleteSet = new Set(resolvedDeletes.map(({ filePath }) => filePath));
    if (deleteSet.size !== resolvedDeletes.length) {
      throw new Error('Dream operations manifest contains duplicate deletes.');
    }
    const archiveSet = new Set(
      resolvedArchives.map(({ filePath }) => filePath),
    );
    if (archiveSet.size !== resolvedArchives.length) {
      throw new Error('Dream operations manifest contains duplicate archives.');
    }

    // Deduplicate paths that appear in both `delete` and `archive` so each
    // source is unlinked once after its archive backup is verified.
    const removalsByFilePath = new Map<
      string,
      { relativePath: string; filePath: string; archive: boolean }
    >();
    for (const item of resolvedDeletes) {
      removalsByFilePath.set(item.filePath, {
        ...item,
        archive: archiveSet.has(item.filePath),
      });
    }
    for (const item of resolvedArchives) {
      if (!removalsByFilePath.has(item.filePath)) {
        removalsByFilePath.set(item.filePath, {
          ...item,
          archive: true,
        });
      }
    }
    const removals = [...removalsByFilePath.values()];
    const removalSet = new Set(removalsByFilePath.keys());

    await Promise.all(
      removals.map(async ({ relativePath, filePath }) => {
        const current = await fs.readFile(filePath, 'utf-8');
        if (current !== beforeSnapshot.get(relativePath)?.content) {
          throw new Error(
            `Dream delete source changed during the run: ${relativePath}`,
          );
        }
      }),
    );

    const dedupedSources = new Set<string>();
    const claimedSources = new Set<string>();
    const survivingTargets: Array<{
      relativePath: string;
      filePath: string;
      content: string;
    }> = [];
    let splitEntries = 0;

    for (const operation of manifest.operations) {
      if (operation.type === 'dedupe') {
        const target = normalizeRelativeMarkdownPath(operation.target);
        const targetFile = await resolveExistingFile(memoryRoot, target);
        if (removalSet.has(targetFile)) {
          throw new Error('Dream dedupe target cannot also be deleted.');
        }
        const content = await validateTarget(targetFile, target);
        survivingTargets.push({
          relativePath: target,
          filePath: targetFile,
          content,
        });
        for (const sourceValue of operation.sources) {
          const source = normalizeRelativeMarkdownPath(sourceValue);
          const sourceFile = await resolveExistingFile(memoryRoot, source);
          if (!removalSet.has(sourceFile) || sourceFile === targetFile) {
            throw new Error('Dream dedupe sources must be deleted files.');
          }
          if (claimedSources.has(sourceFile)) {
            throw new Error('Dream source cannot belong to two operations.');
          }
          claimedSources.add(sourceFile);
          dedupedSources.add(sourceFile);
        }
      } else {
        const source = normalizeRelativeMarkdownPath(operation.source);
        const sourceFile = await resolveExistingFile(memoryRoot, source);
        if (!removalSet.has(sourceFile)) {
          throw new Error('Dream split source must be deleted.');
        }
        if (claimedSources.has(sourceFile)) {
          throw new Error('Dream source cannot belong to two operations.');
        }
        claimedSources.add(sourceFile);
        const targets = operation.targets.map(normalizeRelativeMarkdownPath);
        const resolvedTargets = await Promise.all(
          targets.map(async (relativePath) => ({
            relativePath,
            filePath: await resolveExistingFile(memoryRoot, relativePath),
          })),
        );
        const targetFiles = resolvedTargets.map(({ filePath }) => filePath);
        if (
          new Set(targetFiles).size !== targetFiles.length ||
          targetFiles.some((target) => removalSet.has(target))
        ) {
          throw new Error(
            'Dream split targets must be unique surviving files.',
          );
        }
        const validated = await Promise.all(
          resolvedTargets.map(async (target) => ({
            ...target,
            content: await validateTarget(target.filePath, target.relativePath),
          })),
        );
        survivingTargets.push(...validated);
        splitEntries += 1;
      }
    }

    const verifiedArchives: Array<{
      relativePath: string;
      backupPath: string;
      archiveRoot: string;
      expectedContent: string;
    }> = [];
    for (const item of resolvedArchives) {
      abortSignal?.throwIfAborted();
      const expectedContent = beforeSnapshot.get(item.relativePath)!.content;
      const { backupPath, archiveRoot } = await createExclusiveArchiveBackup(
        realRoot,
        item.relativePath,
        expectedContent,
      );
      createdBackups.set(item.filePath, { backupPath, archiveRoot });
      verifiedArchives.push({
        relativePath: item.relativePath,
        backupPath,
        archiveRoot,
        expectedContent,
      });
    }

    abortSignal?.throwIfAborted();
    if (removals.length > 0) await beforeDelete?.();

    // Re-verify sources, surviving replacement targets and archive backups
    // after the awaited pre-delete callback and immediately before unlinking,
    // so a concurrent edit, a vanished replacement or an archive tamper
    // landing during that await still aborts with zero source loss.
    await Promise.all(
      removals.map(async ({ relativePath, filePath }) => {
        const recheckedPath = await resolveExistingFile(
          memoryRoot,
          relativePath,
        );
        if (recheckedPath !== filePath) {
          throw new Error(
            `Dream delete source path changed during the run: ${relativePath}`,
          );
        }
        const current = await fs.readFile(recheckedPath, 'utf-8');
        if (current !== beforeSnapshot.get(relativePath)?.content) {
          throw new Error(
            `Dream delete source changed during the run: ${relativePath}`,
          );
        }
      }),
    );
    // A replacement that disappears or stops parsing while the callback runs
    // leaves a delete-only merge with no surviving copy of the entry.
    await Promise.all(
      survivingTargets.map(async ({ relativePath, filePath, content }) => {
        const recheckedPath = await resolveExistingFile(
          memoryRoot,
          relativePath,
        );
        if (
          recheckedPath !== filePath ||
          (await validateTarget(recheckedPath, relativePath)) !== content
        ) {
          throw new Error(
            `Dream replacement target changed during the run: ${relativePath}`,
          );
        }
      }),
    );
    await Promise.all(
      verifiedArchives.map(
        async ({ relativePath, backupPath, archiveRoot, expectedContent }) => {
          const stats = await fs.lstat(backupPath);
          if (stats.isSymbolicLink() || !stats.isFile()) {
            throw new Error(
              `Dream archive backup failed pre-unlink check: ${relativePath}`,
            );
          }
          const resolvedBackup = await fs.realpath(backupPath);
          if (!isWithinRoot(resolvedBackup, archiveRoot)) {
            throw new Error(
              `Dream archive backup failed root check: ${relativePath}`,
            );
          }
          const archivedContent = await fs.readFile(resolvedBackup, 'utf-8');
          if (archivedContent !== expectedContent) {
            throw new Error(
              `Dream archive backup content mismatch: ${relativePath}`,
            );
          }
        },
      ),
    );

    // Commit each backup only once its own source has been removed.
    for (const { filePath } of removals) {
      abortSignal?.throwIfAborted();
      await fs.unlink(filePath);
      createdBackups.delete(filePath);
    }

    return {
      deletedPaths: removals.map(({ relativePath }) => relativePath),
      archivedPaths: resolvedArchives.map(({ relativePath }) => relativePath),
      dedupedEntries: dedupedSources.size,
      splitEntries,
      archivedEntries: resolvedArchives.length,
    };
  } catch (error) {
    await Promise.all(
      Array.from(
        createdBackups,
        async ([sourcePath, { backupPath, archiveRoot }]) => {
          // Keep a backup whose source is already gone: removing it would
          // destroy the only remaining copy of that memory.
          const sourcePresent = await fs
            .lstat(sourcePath)
            .then((stats) => stats.isFile())
            .catch(() => false);
          if (sourcePresent) await removeArchiveBackup(backupPath, archiveRoot);
        },
      ),
    );
    throw error;
  } finally {
    await fs.rm(manifestPath, { force: true });
  }
}
