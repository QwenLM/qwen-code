/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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
  archive: string[];
  operations: DreamOperation[];
}

export interface AppliedDreamOperations {
  deletedPaths: string[];
  dedupedEntries: number;
  splitEntries: number;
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

  const archive = record['archive'] === undefined ? [] : record['archive'];
  if (!isStringArray(archive)) throw new Error('Invalid Dream archive list.');
  return { version: 1, delete: record['delete'], archive, operations };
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
): Promise<void> {
  const content = await fs.readFile(filePath, 'utf-8');
  if (!validateStructuredAutoMemoryDocument(content).valid) {
    throw new Error(`Dream target is not a valid memory: ${relativePath}`);
  }
}

export async function applyDreamOperations(
  memoryRoot: string,
  beforeSnapshot: ReadonlyMap<string, { readonly content: string }>,
  abortSignal?: AbortSignal,
  beforeDelete?: () => Promise<void>,
  archiveCandidates?: ReadonlySet<string>,
): Promise<AppliedDreamOperations> {
  const manifestPath = path.join(memoryRoot, DREAM_OPERATIONS_FILENAME);
  let raw: string;
  try {
    raw = await fs.readFile(manifestPath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { deletedPaths: [], dedupedEntries: 0, splitEntries: 0 };
    }
    throw error;
  }

  try {
    const manifest = parseManifest(JSON.parse(raw) as unknown);
    const archivePaths = manifest.archive.map(normalizeRelativeMarkdownPath);
    if (archivePaths.some((key) => !archiveCandidates?.has(key)))
      throw new Error('Not an eligible archive candidate.');
    const deletePaths = [
      ...manifest.delete.map(normalizeRelativeMarkdownPath),
      ...archivePaths,
    ];
    if (deletePaths.some((relativePath) => !beforeSnapshot.has(relativePath))) {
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
    await Promise.all(
      resolvedDeletes.map(async ({ relativePath, filePath }) => {
        const current = await fs.readFile(filePath, 'utf-8');
        if (current !== beforeSnapshot.get(relativePath)?.content) {
          throw new Error(
            `Dream delete source changed during the run: ${relativePath}`,
          );
        }
      }),
    );
    const deleteSet = new Set(resolvedDeletes.map(({ filePath }) => filePath));
    if (deleteSet.size !== resolvedDeletes.length) {
      throw new Error('Dream operations manifest contains duplicate deletes.');
    }
    const dedupedSources = new Set<string>();
    const claimedSources = new Set<string>();
    let splitEntries = 0;

    for (const operation of manifest.operations) {
      if (operation.type === 'dedupe') {
        const target = normalizeRelativeMarkdownPath(operation.target);
        const targetFile = await resolveExistingFile(memoryRoot, target);
        if (deleteSet.has(targetFile)) {
          throw new Error('Dream dedupe target cannot also be deleted.');
        }
        await validateTarget(targetFile, target);
        for (const sourceValue of operation.sources) {
          const source = normalizeRelativeMarkdownPath(sourceValue);
          const sourceFile = await resolveExistingFile(memoryRoot, source);
          if (!deleteSet.has(sourceFile) || sourceFile === targetFile) {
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
        if (!deleteSet.has(sourceFile)) {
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
          targetFiles.some((target) => deleteSet.has(target))
        ) {
          throw new Error(
            'Dream split targets must be unique surviving files.',
          );
        }
        await Promise.all(
          resolvedTargets.map(({ relativePath, filePath }) =>
            validateTarget(filePath, relativePath),
          ),
        );
        splitEntries += 1;
      }
    }

    if (archiveCandidates) {
      for (const { relativePath, filePath } of resolvedDeletes) {
        if (
          archivePaths.includes(relativePath) === claimedSources.has(filePath)
        ) {
          throw new Error(
            'User Dream requires either an archive or a validated replacement for each source.',
          );
        }
      }
    }
    const backups = new Map<string, string>();
    let unlinked = 0;
    try {
      for (const relative of archivePaths) {
        abortSignal?.throwIfAborted();
        const source = await resolveExistingFile(memoryRoot, relative);
        let dir = await fs.realpath(memoryRoot);
        const parts = relative.split('/');
        const name = parts.pop()!;
        for (const segment of [AUTO_MEMORY_ARCHIVE_DIRNAME, ...parts]) {
          dir = path.join(dir, segment);
          await fs
            .mkdir(dir, { mode: 0o700 })
            .catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'EEXIST') throw error;
            });
          if (
            !(await fs.lstat(dir)).isDirectory() ||
            (await fs.realpath(dir)) !== dir
          )
            throw new Error('Unsafe archive directory');
        }
        const original = Buffer.from(beforeSnapshot.get(relative)!.content);
        if (!(await fs.readFile(source)).equals(original))
          throw new Error('Archive source changed or is not UTF-8');
        const copy = async (target: string) => {
          const destination = path.join(dir, target);
          await fs.writeFile(destination, original, {
            flag: 'wx',
            mode: 0o600,
            flush: true,
          });
          backups.set(relative, destination);
        };
        await copy(name).catch(async (error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error;
          await copy(`${name.slice(0, -3)}-${crypto.randomUUID()}.md`);
        });
      }
      if (resolvedDeletes.length > 0) await beforeDelete?.();
      const realRoot = backups.size > 0 ? await fs.realpath(memoryRoot) : '';
      for (const { filePath, relativePath } of resolvedDeletes) {
        const backup = backups.get(relativePath);
        if (backup) {
          const original = Buffer.from(
            beforeSnapshot.get(relativePath)!.content,
          );
          if (
            (await resolveExistingFile(memoryRoot, relativePath)) !==
              filePath ||
            !(await fs.readFile(filePath)).equals(original)
          )
            throw new Error('Archive source changed during the run');
          if (
            (await resolveExistingFile(
              memoryRoot,
              path.relative(realRoot, backup).split(path.sep).join('/'),
            )) !== backup ||
            !(await fs.readFile(backup)).equals(original)
          )
            throw new Error('Archive backup changed during the run');
        }
        abortSignal?.throwIfAborted();
        await fs.unlink(filePath);
        unlinked += 1;
      }
    } catch (error) {
      if (unlinked === 0) {
        const sources = new Map(
          resolvedDeletes.map(({ relativePath, filePath }) => [
            relativePath,
            filePath,
          ]),
        );
        await Promise.allSettled(
          [...backups].map(async ([relative, destination]) => {
            const source = sources.get(relative);
            if (
              source &&
              (await fs.lstat(source).then(
                () => true,
                () => false,
              ))
            )
              await fs.rm(destination, { force: true });
          }),
        );
      }
      throw error;
    }

    return {
      deletedPaths: resolvedDeletes.map(({ relativePath }) => relativePath),
      dedupedEntries: dedupedSources.size,
      splitEntries,
    };
  } finally {
    await fs.rm(manifestPath, { force: true });
  }
}
