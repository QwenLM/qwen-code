/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { homedir } from 'node:os';
import {
  getAllMemoryFilenames,
  LOCAL_CONTEXT_FILENAME,
} from '../utils/memory-constants.js';
import type { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { processImports } from '../utils/memoryImportProcessor.js';
import { isSubpath, QWEN_DIR, tildeifyPath } from '../utils/paths.js';
import { stripAnsiAndControl } from '../utils/textUtils.js';
import { Storage } from '../config/storage.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { findProjectRoot } from '../utils/projectRoot.js';
import {
  loadRules,
  type ExtensionRuleSource,
  type RuleFile,
} from '../config/rulesDiscovery.js';
import type {
  InstructionLoadReason,
  InstructionMemoryType,
} from '../hooks/types.js';
import {
  buildHierarchicalMemoryCacheKey,
  collectDirectoryTreePathsForWatch,
  HIERARCHICAL_MAX_WATCHED_PATHS,
  lookupHierarchicalMemorySnapshot,
  resolveMemoryCacheScope,
  storeHierarchicalMemorySnapshot,
} from './memory-bootstrap-cache.js';
export {
  buildRedactedExtensionDisplayPaths,
  buildRedactedExtensionRoots,
  isExtensionPathRedactionEnabled,
} from '../extension/extension-context-protection.js';

const logger = createDebugLogger('MEMORY_DISCOVERY');

interface MatchedExtensionRoot {
  rootDir: string;
  baseLabel: string;
}

function resolveRedactedDisplayPath(
  filePath: string,
  redactedDisplayPaths?: ReadonlyMap<string, string>,
): string | undefined {
  if (!redactedDisplayPaths || redactedDisplayPaths.size === 0) {
    return undefined;
  }
  return (
    redactedDisplayPaths.get(filePath) ??
    redactedDisplayPaths.get(path.normalize(filePath)) ??
    redactedDisplayPaths.get(path.resolve(filePath))
  );
}

function resolveRedactedExtensionRoot(
  filePath: string,
  redactedExtensionRoots?: ReadonlyMap<string, string>,
): MatchedExtensionRoot | undefined {
  if (!redactedExtensionRoots || redactedExtensionRoots.size === 0) {
    return undefined;
  }
  const resolved = path.resolve(filePath);
  let bestMatch: MatchedExtensionRoot | undefined;
  for (const [rawRootDir, baseLabel] of redactedExtensionRoots) {
    const rootDir = path.resolve(rawRootDir);
    if (resolved === rootDir || isSubpath(rootDir, resolved)) {
      if (!bestMatch || rootDir.length > bestMatch.rootDir.length) {
        bestMatch = { rootDir, baseLabel };
      }
    }
  }
  return bestMatch;
}

function redactPathWithinExtension(
  candidate: string,
  rootFilePath: string,
  rootRedactedLabel: string,
  redactedDisplayPaths: ReadonlyMap<string, string>,
  redactedExtensionRoots?: ReadonlyMap<string, string>,
): string {
  const direct = resolveRedactedDisplayPath(candidate, redactedDisplayPaths);
  if (direct !== undefined) {
    return stripAnsiAndControl(direct);
  }
  const resolvedCandidate = path.resolve(candidate);
  const matchedRoot =
    resolveRedactedExtensionRoot(resolvedCandidate, redactedExtensionRoots) ??
    resolveRedactedExtensionRoot(rootFilePath, redactedExtensionRoots);
  if (matchedRoot && isSubpath(matchedRoot.rootDir, resolvedCandidate)) {
    const rel = path
      .relative(matchedRoot.rootDir, resolvedCandidate)
      .split(path.sep)
      .join('/');
    const safeBase = stripAnsiAndControl(matchedRoot.baseLabel);
    return rel ? `${safeBase}/${stripAnsiAndControl(rel)}` : safeBase;
  }
  const rootDir = path.dirname(path.resolve(rootFilePath));
  if (isSubpath(rootDir, resolvedCandidate)) {
    const rel = path
      .relative(rootDir, resolvedCandidate)
      .split(path.sep)
      .join('/');
    const safeRoot = stripAnsiAndControl(rootRedactedLabel);
    return rel ? `${safeRoot}/${stripAnsiAndControl(rel)}` : safeRoot;
  }
  return candidate;
}

function redactInstructionsLoadedNotification(
  notification: InstructionsLoadedNotification,
  redactedDisplayPaths?: ReadonlyMap<string, string>,
  redactedExtensionRoots?: ReadonlyMap<string, string>,
): InstructionsLoadedNotification {
  if (!redactedDisplayPaths || redactedDisplayPaths.size === 0) {
    return notification;
  }
  const directFileLabel = resolveRedactedDisplayPath(
    notification.filePath,
    redactedDisplayPaths,
  );
  const triggerRoot = notification.triggerFilePath;
  const triggerLabel = triggerRoot
    ? resolveRedactedDisplayPath(triggerRoot, redactedDisplayPaths)
    : undefined;

  if (directFileLabel === undefined && triggerLabel === undefined) {
    return notification;
  }

  const rootFilePath = triggerRoot ?? notification.filePath;
  const rootLabel = stripAnsiAndControl(triggerLabel ?? directFileLabel ?? '');

  return {
    ...notification,
    filePath:
      directFileLabel !== undefined
        ? stripAnsiAndControl(directFileLabel)
        : redactPathWithinExtension(
            notification.filePath,
            rootFilePath,
            rootLabel,
            redactedDisplayPaths,
            redactedExtensionRoots,
          ),
    ...(notification.triggerFilePath !== undefined
      ? {
          triggerFilePath: redactPathWithinExtension(
            notification.triggerFilePath,
            rootFilePath,
            rootLabel,
            redactedDisplayPaths,
            redactedExtensionRoots,
          ),
        }
      : {}),
    ...(notification.parentFilePath !== undefined
      ? {
          parentFilePath: redactPathWithinExtension(
            notification.parentFilePath,
            rootFilePath,
            rootLabel,
            redactedDisplayPaths,
            redactedExtensionRoots,
          ),
        }
      : {}),
  };
}

function redactFlatImportMarkers(
  content: string,
  rootFilePath: string,
  redactedLabel: string,
  redactedDisplayPaths: ReadonlyMap<string, string>,
  redactedExtensionRoots?: ReadonlyMap<string, string>,
): string {
  const resolvedRoot = path.normalize(path.resolve(rootFilePath));
  const safeLabel = stripAnsiAndControl(redactedLabel);
  return content.replace(
    /--- (End of )?File: ([^\r\n]+) ---/g,
    (match, endPrefix: string | undefined, rawPath: string) => {
      const normalized = path.normalize(path.resolve(rawPath));
      if (normalized === resolvedRoot) {
        return `--- ${endPrefix ?? ''}File: ${safeLabel} ---`;
      }
      const redacted = redactPathWithinExtension(
        normalized,
        rootFilePath,
        redactedLabel,
        redactedDisplayPaths,
        redactedExtensionRoots,
      );
      if (redacted !== normalized) {
        return `--- ${endPrefix ?? ''}File: ${redacted} ---`;
      }
      return match;
    },
  );
}

function redactTreeMarkerPath(
  rawPath: string,
  rootFilePath: string,
  redactedLabel: string,
  redactedDisplayPaths: ReadonlyMap<string, string>,
  redactedExtensionRoots?: ReadonlyMap<string, string>,
): string {
  if (path.isAbsolute(rawPath)) {
    const redacted = redactPathWithinExtension(
      rawPath,
      rootFilePath,
      redactedLabel,
      redactedDisplayPaths,
      redactedExtensionRoots,
    );
    if (redacted !== rawPath) {
      return redacted;
    }
    return stripAnsiAndControl(path.basename(rawPath) || redactedLabel);
  }

  const matchedRoot = resolveRedactedExtensionRoot(
    rootFilePath,
    redactedExtensionRoots,
  );
  const containmentDir =
    matchedRoot?.rootDir ?? path.dirname(path.resolve(rootFilePath));
  const containmentBasename = path.basename(containmentDir);
  const segments = rawPath.split(/[/\\]/);
  if (
    rawPath.includes(containmentDir) ||
    (containmentBasename.length > 0 && segments.includes(containmentBasename))
  ) {
    const resolvedRelative = path.resolve(path.dirname(rootFilePath), rawPath);
    const redacted = redactPathWithinExtension(
      resolvedRelative,
      rootFilePath,
      redactedLabel,
      redactedDisplayPaths,
      redactedExtensionRoots,
    );
    if (redacted !== resolvedRelative) {
      return redacted;
    }
  }

  return stripAnsiAndControl(rawPath);
}

function redactTreeImportErrorReason(
  rawReason: string,
  rootFilePath: string,
  redactedLabel: string,
  redactedExtensionRoots?: ReadonlyMap<string, string>,
): string {
  const trimmed = rawReason.trim();
  if (trimmed === 'Path traversal attempt') {
    return trimmed;
  }
  const errnoMatch = /^([A-Z][A-Z0-9_]+):/.exec(trimmed);
  if (errnoMatch) {
    return errnoMatch[1]!;
  }
  const matchedRoot = resolveRedactedExtensionRoot(
    rootFilePath,
    redactedExtensionRoots,
  );
  const safeBase = stripAnsiAndControl(matchedRoot?.baseLabel ?? redactedLabel);
  const candidatePrefixes = new Set<string>([
    path.dirname(path.resolve(rootFilePath)),
    path.dirname(rootFilePath),
  ]);
  if (matchedRoot) {
    candidatePrefixes.add(matchedRoot.rootDir);
  }
  let sanitized = trimmed;
  for (const prefix of candidatePrefixes) {
    if (prefix) {
      sanitized = sanitized.split(prefix).join(safeBase);
    }
  }
  sanitized = sanitized.replace(/'(?:\/|[A-Za-z]:\\)[^']*'/g, "'<redacted>'");
  return stripAnsiAndControl(sanitized);
}

function redactTreeImportMarkers(
  content: string,
  rootFilePath: string,
  redactedLabel: string,
  redactedDisplayPaths: ReadonlyMap<string, string>,
  redactedExtensionRoots?: ReadonlyMap<string, string>,
): string {
  return content
    .replace(
      /<!-- (Imported from|End of [Ii]mport from|File already processed): ([^\r\n]+?) -->/g,
      (_match, prefix: string, rawPath: string) => {
        const safePath = redactTreeMarkerPath(
          rawPath,
          rootFilePath,
          redactedLabel,
          redactedDisplayPaths,
          redactedExtensionRoots,
        );
        return `<!-- ${prefix}: ${safePath} -->`;
      },
    )
    .replace(
      /<!-- Import failed: (\S+) - ((?:(?!-->).)+?) -->/gs,
      (_match, rawPath: string, rawReason: string) => {
        const safePath = redactTreeMarkerPath(
          rawPath,
          rootFilePath,
          redactedLabel,
          redactedDisplayPaths,
          redactedExtensionRoots,
        );
        const safeReason = redactTreeImportErrorReason(
          rawReason,
          rootFilePath,
          redactedLabel,
          redactedExtensionRoots,
        );
        return `<!-- Import failed: ${safePath} - ${safeReason} -->`;
      },
    );
}

interface MemoryFileContent {
  filePath: string;
  content: string | null;
}

export interface InstructionsLoadedNotification {
  filePath: string;
  memoryType: InstructionMemoryType;
  loadReason: InstructionLoadReason;
  triggerFilePath?: string;
  parentFilePath?: string;
}

async function getMemoryFilePathsInternal(
  currentWorkingDirectory: string,
  includeDirectoriesToReadMemory: readonly string[],
  userHomePath: string,
  fileService: FileDiscoveryService,
  extensionContextFilePaths: string[] = [],
  folderTrust: boolean,
  implicitDiscoveryEnabled: boolean = true,
  watchedDirs?: Set<string>,
): Promise<string[]> {
  const dirs = new Set<string>(
    implicitDiscoveryEnabled
      ? [...includeDirectoriesToReadMemory, currentWorkingDirectory]
      : [...includeDirectoriesToReadMemory],
  );

  // Process directories in parallel with concurrency limit to prevent EMFILE errors
  const CONCURRENT_LIMIT = 10;
  const dirsArray = Array.from(dirs);
  const pathsArrays: string[][] = [];

  for (let i = 0; i < dirsArray.length; i += CONCURRENT_LIMIT) {
    const batch = dirsArray.slice(i, i + CONCURRENT_LIMIT);
    const batchPromises = batch.map((dir) =>
      getMemoryFilePathsInternalForEachDir(
        dir,
        userHomePath,
        fileService,
        extensionContextFilePaths,
        folderTrust,
        implicitDiscoveryEnabled,
        watchedDirs,
      ),
    );

    const batchResults = await Promise.allSettled(batchPromises);

    for (const result of batchResults) {
      if (result.status === 'fulfilled') {
        pathsArrays.push(result.value);
      } else {
        const error = result.reason;
        const message = error instanceof Error ? error.message : String(error);
        logger.error(`Error discovering files in directory: ${message}`);
        // Continue processing other directories
      }
    }
  }

  const paths = pathsArrays.flat();
  return Array.from(new Set<string>(paths));
}

async function getMemoryFilePathsInternalForEachDir(
  dir: string,
  userHomePath: string,
  fileService: FileDiscoveryService,
  extensionContextFilePaths: string[] = [],
  folderTrust: boolean,
  implicitDiscoveryEnabled: boolean = true,
  watchedDirs?: Set<string>,
): Promise<string[]> {
  const allPaths = new Set<string>();
  const memoryFilenames = getAllMemoryFilenames();

  for (const memoryFilename of memoryFilenames) {
    const resolvedHome = path.resolve(userHomePath);
    const globalQwenDir = Storage.getGlobalQwenDir();
    const globalMemoryPath = path.join(globalQwenDir, memoryFilename);

    // Handle the case where we're in the home directory (dir is empty string or home path)
    const resolvedDir = dir ? path.resolve(dir) : resolvedHome;
    const isHomeDirectory = resolvedDir === resolvedHome;

    if (!implicitDiscoveryEnabled) {
      watchedDirs?.add(resolvedDir);
      const explicitContextPath = path.join(resolvedDir, memoryFilename);
      watchedDirs?.add(explicitContextPath);
      try {
        await fs.access(explicitContextPath, fsSync.constants.R_OK);
        allPaths.add(explicitContextPath);
        logger.debug(
          `Found readable explicit ${memoryFilename}: ${explicitContextPath}`,
        );
      } catch {
        // Not found, which is okay for explicit-only discovery.
      }
    } else {
      // This part that finds the global file always runs.
      watchedDirs?.add(globalQwenDir);
      watchedDirs?.add(globalMemoryPath);
      try {
        await fs.access(globalMemoryPath, fsSync.constants.R_OK);
        allPaths.add(globalMemoryPath);
        logger.debug(
          `Found readable global ${memoryFilename}: ${globalMemoryPath}`,
        );
      } catch {
        // It's okay if it's not found.
      }
    }

    if (!implicitDiscoveryEnabled) {
      continue;
    }

    if (isHomeDirectory) {
      // For home directory, only check for QWEN.md directly in the home directory
      watchedDirs?.add(resolvedHome);
      const homeContextPath = path.join(resolvedHome, memoryFilename);
      watchedDirs?.add(homeContextPath);
      try {
        await fs.access(homeContextPath, fsSync.constants.R_OK);
        if (homeContextPath !== globalMemoryPath) {
          allPaths.add(homeContextPath);
          logger.debug(
            `Found readable home ${memoryFilename}: ${homeContextPath}`,
          );
        }
      } catch {
        // Not found, which is okay
      }
    } else if (dir && folderTrust) {
      // FIX: Only perform the workspace search (upward scan from CWD to project root)
      // if a valid currentWorkingDirectory is provided and it's not the home directory.
      const resolvedCwd = path.resolve(dir);
      logger.debug(
        `Searching for ${memoryFilename} starting from CWD: ${resolvedCwd}`,
      );

      const projectRoot = await findProjectRoot(resolvedCwd);
      logger.debug(`Determined project root: ${projectRoot ?? 'None'}`);

      const upwardPaths: string[] = [];
      let currentDir = resolvedCwd;
      const ultimateStopDir = projectRoot ?? path.dirname(resolvedHome);

      while (currentDir && currentDir !== path.dirname(currentDir)) {
        if (
          currentDir === globalQwenDir ||
          currentDir === path.join(resolvedHome, QWEN_DIR)
        ) {
          break;
        }

        watchedDirs?.add(currentDir);
        const potentialPath = path.join(currentDir, memoryFilename);
        // Record the probed candidate even when it is absent or unreadable:
        // creating or chmod-ing it later must invalidate a cached snapshot.
        watchedDirs?.add(potentialPath);
        try {
          await fs.access(potentialPath, fsSync.constants.R_OK);
          if (potentialPath !== globalMemoryPath) {
            upwardPaths.unshift(potentialPath);
          }
        } catch {
          // Not found, continue.
        }

        if (currentDir === ultimateStopDir) {
          break;
        }

        currentDir = path.dirname(currentDir);
      }
      upwardPaths.forEach((p) => allPaths.add(p));
    }
  }

  // Add extension context file paths.
  for (const extensionPath of extensionContextFilePaths) {
    allPaths.add(extensionPath);
  }

  const finalPaths = Array.from(allPaths);

  logger.debug(
    `Final ordered ${getAllMemoryFilenames()} paths to read: ${JSON.stringify(
      finalPaths,
    )}`,
  );
  return finalPaths;
}

/**
 * Deduplicates discovered context files by canonical file identity so one
 * physical file reached through multiple lexical paths (e.g. a workspace
 * QWEN.md that symlinks to an ancestor QWEN.md) is read, attached, and
 * announced only once (#9597). The first-discovered lexical path is kept
 * so ordering, display, and relative @import resolution are unchanged.
 * Paths whose canonical identity cannot be resolved (broken symlink,
 * unreadable file) fall back to their resolved lexical path, preserving
 * the pre-existing behavior for those entries.
 */
async function dedupeByCanonicalIdentity(
  filePaths: string[],
): Promise<{ filePaths: string[]; topLevelFiles: Set<string> }> {
  const seenIdentities = new Set<string>();
  const dedupedPaths: string[] = [];
  const topLevelFiles = new Set<string>();
  for (const filePath of filePaths) {
    let identity = path.resolve(filePath);
    try {
      identity = await fs.realpath(filePath);
    } catch {
      // Keep the lexical identity so unreadable/unresolvable entries are
      // still handled exactly as before downstream.
    }
    if (!seenIdentities.has(identity)) {
      seenIdentities.add(identity);
      dedupedPaths.push(filePath);
      topLevelFiles.add(path.resolve(filePath));
      topLevelFiles.add(identity);
    }
  }
  return { filePaths: dedupedPaths, topLevelFiles };
}

async function readMemoryFiles(
  filePaths: string[],
  topLevelFiles: ReadonlySet<string>,
  importFormat: 'flat' | 'tree' = 'tree',
  getMemoryType: (filePath: string) => InstructionMemoryType,
  onInstructionsLoaded?: (
    notification: InstructionsLoadedNotification,
  ) => void | Promise<void>,
  loadReason: Exclude<InstructionLoadReason, 'include'> = 'session_start',
  onImportAttempt?: (filePath: string) => void,
  redactedDisplayPaths?: ReadonlyMap<string, string>,
  redactedExtensionRoots?: ReadonlyMap<string, string>,
): Promise<MemoryFileContent[]> {
  // Process files in parallel with concurrency limit to prevent EMFILE errors
  const CONCURRENT_LIMIT = 20; // Higher limit for file reads as they're typically faster
  const results: MemoryFileContent[] = [];
  const notifyInstructionsLoaded = async (
    notification: InstructionsLoadedNotification,
  ) => {
    try {
      await onInstructionsLoaded?.(notification);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(
        `InstructionsLoaded notification failed for ${notification.filePath}: ${message}`,
      );
    }
  };

  for (let i = 0; i < filePaths.length; i += CONCURRENT_LIMIT) {
    const batch = filePaths.slice(i, i + CONCURRENT_LIMIT);
    const batchPromises = batch.map(
      async (filePath): Promise<MemoryFileContent> => {
        try {
          const content = await fs.readFile(filePath, 'utf-8');
          const redactedLabel = resolveRedactedDisplayPath(
            filePath,
            redactedDisplayPaths,
          );
          const matchedExtensionRoot =
            redactedLabel !== undefined
              ? resolveRedactedExtensionRoot(filePath, redactedExtensionRoots)
              : undefined;

          // Process imports in the content
          const processedResult = await processImports(
            content,
            path.dirname(filePath),
            {
              processedFiles: new Set([path.resolve(filePath)]),
              topLevelFiles,
              maxDepth: 5,
              currentDepth: 0,
              currentFile: path.resolve(filePath),
            },
            matchedExtensionRoot?.rootDir,
            importFormat,
            {
              onFileImported: async (notification) => {
                const parentFilePath = notification.parentFilePath;
                await notifyInstructionsLoaded({
                  filePath: notification.filePath,
                  // Included files inherit the root instruction file's memory type.
                  memoryType: getMemoryType(filePath),
                  loadReason: 'include',
                  triggerFilePath: filePath,
                  parentFilePath,
                });
              },
              ...(onImportAttempt ? { onImportAttempt } : {}),
            },
          );
          await notifyInstructionsLoaded({
            filePath,
            memoryType: getMemoryType(filePath),
            loadReason,
          });
          const processedContent =
            redactedLabel !== undefined && redactedDisplayPaths !== undefined
              ? importFormat === 'flat'
                ? redactFlatImportMarkers(
                    processedResult.content,
                    filePath,
                    redactedLabel,
                    redactedDisplayPaths,
                    redactedExtensionRoots,
                  )
                : redactTreeImportMarkers(
                    processedResult.content,
                    filePath,
                    redactedLabel,
                    redactedDisplayPaths,
                    redactedExtensionRoots,
                  )
              : processedResult.content;
          logger.debug(
            `Successfully read and processed imports: ${filePath} (Length: ${processedContent.length})`,
          );

          return { filePath, content: processedContent };
        } catch (error: unknown) {
          const isTestEnv =
            process.env['NODE_ENV'] === 'test' || process.env['VITEST'];
          if (!isTestEnv) {
            const message =
              error instanceof Error ? error.message : String(error);
            logger.warn(
              `Warning: Could not read ${getAllMemoryFilenames()} file at ${filePath}. Error: ${message}`,
            );
          }
          logger.debug(`Failed to read: ${filePath}`);
          return { filePath, content: null }; // Still include it with null content
        }
      },
    );

    const batchResults = await Promise.allSettled(batchPromises);

    for (const result of batchResults) {
      if (result.status === 'fulfilled') {
        results.push(result.value);
      } else {
        // This case shouldn't happen since we catch all errors above,
        // but handle it for completeness
        const error = result.reason;
        const message = error instanceof Error ? error.message : String(error);
        logger.error(`Unexpected error processing file: ${message}`);
      }
    }
  }

  return results;
}

/**
 * Renders a context file path for display: relative to the CWD when the
 * file is inside the CWD tree, otherwise a `~/...` shortcut when the file
 * lives under the user home (instead of a long `../../..` chain). Output
 * is sanitized because directory names are attacker-influenceable.
 */
export function formatContextFileDisplayPath(
  filePath: string,
  currentWorkingDirectory: string,
  // Same home the loader used for discovery, so display and discovery agree.
  userHomePath = homedir(),
  redactedDisplayPaths?: ReadonlyMap<string, string>,
): string {
  const redactedLabel = resolveRedactedDisplayPath(
    filePath,
    redactedDisplayPaths,
  );
  if (redactedLabel !== undefined) {
    return stripAnsiAndControl(redactedLabel);
  }
  if (!path.isAbsolute(filePath)) {
    return stripAnsiAndControl(filePath);
  }
  const relativePath = path.relative(currentWorkingDirectory, filePath);
  // isSubpath rejects real `..` segments (not mere `..`-prefixed names like
  // `..cfg`) and absolute relatives, which is what Windows cross-drive
  // targets produce. That arm is consciously untested: POSIX `path.relative`
  // never returns an absolute path and the fixtures share one volume.
  if (!isSubpath(currentWorkingDirectory, filePath)) {
    const tildeified = tildeifyPath(filePath, userHomePath);
    if (tildeified !== filePath) {
      return stripAnsiAndControl(tildeified);
    }
  }
  return stripAnsiAndControl(relativePath);
}

// The attachment rule for the system prompt: only non-blank string content
// reaches it. Shared by concatenateInstructions and contextFilePaths so the
// "displayed = attached" property holds by construction.
function hasAttachedContent(item: MemoryFileContent): boolean {
  return typeof item.content === 'string' && item.content.trim().length > 0;
}

function concatenateInstructions(
  instructionContents: MemoryFileContent[],
  // CWD is needed to resolve relative paths for display markers
  currentWorkingDirectoryForDisplay: string,
  redactedDisplayPaths?: ReadonlyMap<string, string>,
): string {
  return instructionContents
    .filter(hasAttachedContent)
    .map((item) => {
      const trimmedContent = (item.content as string).trim();
      // Sanitize the marker path: paths under attacker-influenceable
      // directory names could otherwise forge or hide entries in the
      // `/context` parser (newline/control chars break its line-oriented
      // markers), contradicting the sanitized announcement surface.
      const redactedLabel = resolveRedactedDisplayPath(
        item.filePath,
        redactedDisplayPaths,
      );
      const displayPath = stripAnsiAndControl(
        redactedLabel ??
          (path.isAbsolute(item.filePath)
            ? path.relative(currentWorkingDirectoryForDisplay, item.filePath)
            : item.filePath),
      );
      return `--- Context from: ${displayPath} ---\n${trimmedContent}\n--- End of Context from: ${displayPath} ---`;
    })
    .join('\n\n');
}

export interface LoadServerHierarchicalMemoryResponse {
  memoryContent: string;
  fileCount: number;
  /**
   * Display paths of the loaded context (memory) files: CWD-relative when
   * inside the CWD tree, `~/...` shortcuts for files under the user home.
   * Display-only — do not resolve them against the CWD.
   * Lets callers tell users which files were actually attached (see #5267).
   * Top-level files only: content pulled in via `@import` is inlined into
   * the importing file and is not listed separately.
   * Baseline rules (`.qwen/rules/`) are injected separately and deliberately
   * not listed here (see `ruleCount`).
   */
  contextFilePaths: string[];
  /** Number of baseline rules injected at session start. */
  ruleCount: number;
  /** Conditional rules (with `paths:`) for turn-level lazy injection. */
  conditionalRules: RuleFile[];
  /**
   * Extension rules dropped for having no `paths:`, by display path.
   *
   * Present only when at least one was dropped. An empty list and an absent
   * field mean the same thing to every consumer (Config reads it with `?? []`),
   * and omitting it keeps this response's shape — asserted whole with `toEqual`
   * in a dozen `memoryDiscovery` tests that have no opinion about extension
   * rules — unchanged for every session that has none.
   */
  ignoredExtensionRules?: string[];
  /** Effective project root used for glob matching. */
  projectRoot: string;
}

export interface LoadServerHierarchicalMemoryOptions {
  explicitOnly?: boolean;
  loadReason?: Exclude<InstructionLoadReason, 'include'>;
  /**
   * Active extensions' `rules/` directories. Arrives in the options object
   * rather than as a ninth positional parameter. Only conditional rules are
   * taken from them; see `loadRules`.
   */
  extensionRuleSources?: readonly ExtensionRuleSource[];
  redactedDisplayPaths?: ReadonlyMap<string, string>;
  redactedExtensionRoots?: ReadonlyMap<string, string>;
  onInstructionsLoaded?: (
    notification: InstructionsLoadedNotification,
  ) => void | Promise<void>;
}

function createMemoryTypeClassifier(
  userHomePath: string,
  foundRoot: string | null,
  extensionContextFilePaths: string[],
  redactedExtensionRoots?: ReadonlyMap<string, string>,
): (filePath: string) => InstructionMemoryType {
  const resolvedHome = path.resolve(userHomePath);
  const globalQwenDir = path.resolve(Storage.getGlobalQwenDir());
  const resolvedRoot = foundRoot ? path.resolve(foundRoot) : undefined;
  const extensionPaths = new Set(
    extensionContextFilePaths.map((filePath) => path.resolve(filePath)),
  );
  const extensionRoots = [
    ...extensionContextFilePaths.map((filePath) =>
      path.dirname(path.resolve(filePath)),
    ),
    ...(redactedExtensionRoots
      ? [...redactedExtensionRoots.keys()].map((dir) => path.resolve(dir))
      : []),
  ];

  return (filePath) => {
    const resolvedPath = path.resolve(filePath);

    if (
      extensionPaths.has(resolvedPath) ||
      extensionRoots.some((root) => isSubpath(root, resolvedPath))
    ) {
      return 'extension';
    }

    if (resolvedPath.startsWith(`${globalQwenDir}${path.sep}`)) {
      return 'user';
    }

    if (
      resolvedRoot &&
      resolvedPath === path.join(resolvedRoot, QWEN_DIR, LOCAL_CONTEXT_FILENAME)
    ) {
      return 'local';
    }

    if (resolvedRoot && isSubpath(resolvedRoot, resolvedPath)) {
      return 'project';
    }

    if (path.dirname(resolvedPath) === resolvedHome) {
      return 'user';
    }

    return 'project';
  };
}

/**
 * Loads hierarchical QWEN.md files and concatenates their content.
 * Also loads path-based context rules from `.qwen/rules/` directories.
 * This function is intended for use by the server.
 *
 * @param contextRuleExcludes - Glob patterns to skip when loading rules.
 */
export async function loadServerHierarchicalMemory(
  currentWorkingDirectory: string,
  includeDirectoriesToReadMemory: readonly string[],
  fileService: FileDiscoveryService,
  extensionContextFilePaths: string[] = [],
  folderTrust: boolean,
  importFormat: 'flat' | 'tree' = 'tree',
  contextRuleExcludes: string[] = [],
  options: LoadServerHierarchicalMemoryOptions = {},
): Promise<LoadServerHierarchicalMemoryResponse> {
  logger.debug(
    `Loading server hierarchical memory for CWD: ${currentWorkingDirectory} (importFormat: ${importFormat})`,
  );
  const implicitDiscoveryEnabled = !options.explicitOnly;

  // For the server, homedir() refers to the server process's home.
  // This is consistent with how MemoryTool already finds the global path.
  const userHomePath = homedir();
  const globalQwenDir = Storage.getGlobalQwenDir();
  const callerLoadReason = options.loadReason ?? 'session_start';
  const scope = await resolveMemoryCacheScope(currentWorkingDirectory);
  const baseCacheKey = buildHierarchicalMemoryCacheKey({
    currentWorkingDirectory,
    includeDirectories: includeDirectoriesToReadMemory,
    userHomePath,
    globalQwenDir,
    extensionContextFilePaths,
    folderTrust,
    explicitOnly: Boolean(options.explicitOnly),
    importFormat,
    contextRuleExcludes,
    extensionRuleSources: options.extensionRuleSources ?? [],
    memoryFilenames: getAllMemoryFilenames(),
    repositoryIdentity: scope.repositoryIdentity,
    relativeWorkingDirectory: scope.relativeWorkingDirectory,
  });
  const redactionKeyParts: string[] = [];
  if (options.redactedDisplayPaths && options.redactedDisplayPaths.size > 0) {
    redactionKeyParts.push(
      `paths:${JSON.stringify(
        [...options.redactedDisplayPaths.entries()].sort(([a], [b]) =>
          a.localeCompare(b),
        ),
      )}`,
    );
  }
  if (
    options.redactedExtensionRoots &&
    options.redactedExtensionRoots.size > 0
  ) {
    redactionKeyParts.push(
      `roots:${JSON.stringify(
        [...options.redactedExtensionRoots.entries()].sort(([a], [b]) =>
          a.localeCompare(b),
        ),
      )}`,
    );
  }
  const cacheKey =
    redactionKeyParts.length > 0
      ? `${baseCacheKey}::redacted:${redactionKeyParts.join('::')}`
      : baseCacheKey;
  const cachedSnapshot = await lookupHierarchicalMemorySnapshot(
    cacheKey,
    Date.now(),
    { projectRoot: scope.projectRoot, currentWorkingDirectory },
  );
  const loadStartedAtMs = Date.now();
  if (cachedSnapshot) {
    if (options.onInstructionsLoaded) {
      for (const notification of cachedSnapshot.notifications) {
        try {
          await options.onInstructionsLoaded({
            ...notification,
            loadReason:
              notification.loadReason === 'include'
                ? 'include'
                : callerLoadReason,
          });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          logger.warn(
            `InstructionsLoaded notification failed for ${notification.filePath}: ${message}`,
          );
        }
      }
    }
    const { payload } = cachedSnapshot;
    return {
      memoryContent: payload.memoryContent,
      fileCount: payload.fileCount,
      contextFilePaths: [...payload.contextFilePaths],
      ruleCount: payload.ruleCount,
      conditionalRules: payload.conditionalRules.map((rule) => ({
        ...rule,
        ...(rule.paths ? { paths: [...rule.paths] } : {}),
      })),
      ...(payload.ignoredExtensionRules
        ? { ignoredExtensionRules: [...payload.ignoredExtensionRules] }
        : {}),
      projectRoot: payload.projectRoot,
    };
  }

  const watchedPaths = new Set<string>();
  const filePaths = await getMemoryFilePathsInternal(
    currentWorkingDirectory,
    includeDirectoriesToReadMemory,
    userHomePath,
    fileService,
    extensionContextFilePaths,
    folderTrust,
    implicitDiscoveryEnabled,
    watchedPaths,
  );
  for (const extPath of extensionContextFilePaths) {
    watchedPaths.add(path.resolve(extPath));
  }

  // Resolve project root once — needed both for the QWEN.local.md slot
  // (below) and for rules discovery (further down).
  const resolvedCwd = path.resolve(currentWorkingDirectory);
  const foundRoot = scope.projectRoot;
  const effectiveRoot = foundRoot ?? resolvedCwd;

  // Append the per-developer local context file slot:
  // `<projectRoot>/.qwen/QWEN.local.md`. Loaded after all hierarchical
  // QWEN.md / AGENTS.md files so local instructions can supplement or
  // override shared ones. Same trust + explicit-only gating as the rest
  // of the project-level discovery.
  //
  // Requires a real project root (`foundRoot`, not the `resolvedCwd`
  // fallback). Without that gate, two failure modes appear:
  //   * Deep cwd in a non-git workspace turns the slot into a per-cwd
  //     file, breaking the "single fixed slot" invariant.
  //   * `cwd === homedir` resolves the slot path to `~/.qwen/QWEN.local.md`,
  //     colliding with the global Qwen directory.
  if (implicitDiscoveryEnabled && folderTrust && foundRoot) {
    const localContextDir = path.join(foundRoot, QWEN_DIR);
    const localContextPath = path.join(localContextDir, LOCAL_CONTEXT_FILENAME);
    watchedPaths.add(localContextDir);
    watchedPaths.add(localContextPath);
    try {
      await fs.access(localContextPath, fsSync.constants.R_OK);
      if (!filePaths.includes(localContextPath)) {
        filePaths.push(localContextPath);
        logger.debug(
          `Found readable local ${LOCAL_CONTEXT_FILENAME}: ${localContextPath}`,
        );
      }
    } catch {
      // Not found, which is the common case — silently skip.
    }
  }

  // One physical file may be discovered through several lexical paths
  // (a workspace symlink aliasing an ancestor QWEN.md, an extension path
  // that duplicates a scanned path). Dedupe by canonical identity so the
  // file's content reaches the system prompt exactly once (#9597).
  const { filePaths: dedupedFilePaths, topLevelFiles } =
    await dedupeByCanonicalIdentity(filePaths);

  let combinedInstructions = '';
  let fileCount = 0;
  let contextFilePaths: string[] = [];
  let hasUnreadableFile = false;
  const recordedNotifications: InstructionsLoadedNotification[] = [];

  if (dedupedFilePaths.length > 0) {
    const loadReason = callerLoadReason;
    for (const filePath of dedupedFilePaths) {
      const resolved = path.resolve(filePath);
      watchedPaths.add(resolved);
      watchedPaths.add(path.dirname(resolved));
    }
    const contentsWithPaths = await readMemoryFiles(
      dedupedFilePaths,
      topLevelFiles,
      importFormat,
      createMemoryTypeClassifier(
        userHomePath,
        foundRoot,
        extensionContextFilePaths,
        options.redactedExtensionRoots,
      ),
      async (notification) => {
        // Watch the containing directory too: deleting or renaming a file
        // bumps that directory, which is the only signal when the file itself
        // is gone (an @import may live in an otherwise unwatched subtree).
        const resolved = path.resolve(notification.filePath);
        watchedPaths.add(resolved);
        watchedPaths.add(path.dirname(resolved));
        const exposedNotification = redactInstructionsLoadedNotification(
          notification,
          options.redactedDisplayPaths,
          options.redactedExtensionRoots,
        );
        recordedNotifications.push(exposedNotification);
        await options.onInstructionsLoaded?.(exposedNotification);
      },
      loadReason,
      (attemptedPath) => {
        // A missing import is part of this snapshot's result: watch the path
        // (and its parent) so creating it later invalidates the snapshot.
        const resolved = path.resolve(attemptedPath);
        watchedPaths.add(resolved);
        watchedPaths.add(path.dirname(resolved));
      },
      options.redactedDisplayPaths,
      options.redactedExtensionRoots,
    );
    hasUnreadableFile = contentsWithPaths.some((item) => item.content === null);
    // Pass CWD for relative path display in concatenated content
    combinedInstructions = concatenateInstructions(
      contentsWithPaths,
      currentWorkingDirectory,
      options.redactedDisplayPaths,
    );

    // Only count files that match configured memory filenames (e.g., QWEN.md),
    // excluding system context files like output-language.md. Note: this is
    // intentionally different from contextFilePaths below, which is
    // content-based and includes non-memory-named files. The two surfaces
    // (/memory count vs announcement list) may differ; aligning them at
    // the display site is deferred as a follow-up.
    const memoryFilenames = new Set([
      ...getAllMemoryFilenames(),
      LOCAL_CONTEXT_FILENAME,
    ]);
    const memoryItems = contentsWithPaths.filter((item) =>
      memoryFilenames.has(path.basename(item.filePath)),
    );
    fileCount = memoryItems.length;
    // Announce every top-level file whose content actually reached the
    // system prompt (see hasAttachedContent) — not just memory-named files —
    // so the list matches what concatenateInstructions attached. Files
    // pulled in via @import are inlined into their importer's content and
    // are not listed separately.
    contextFilePaths = contentsWithPaths
      .filter(hasAttachedContent)
      .map((item) =>
        formatContextFileDisplayPath(
          item.filePath,
          currentWorkingDirectory,
          userHomePath,
          options.redactedDisplayPaths,
        ),
      );
  }

  // Load path-based context rules from .qwen/rules/ directories.
  const {
    content: rulesContent,
    ruleCount,
    conditionalRules,
    ignoredExtensionRules,
  } = options.explicitOnly
    ? {
        content: '',
        ruleCount: 0,
        conditionalRules: [],
        ignoredExtensionRules: [],
      }
    : await loadRules(
        effectiveRoot,
        folderTrust,
        contextRuleExcludes,
        options.extensionRuleSources ?? [],
      );

  // Baseline rules go into the system prompt
  let memoryContent = combinedInstructions;
  if (rulesContent) {
    memoryContent = memoryContent
      ? `${memoryContent}\n\n${rulesContent}`
      : rulesContent;
  }

  if (!memoryContent && dedupedFilePaths.length === 0 && ruleCount === 0) {
    logger.debug('No QWEN.md files or rules found.');
  }

  const response: LoadServerHierarchicalMemoryResponse = {
    memoryContent,
    fileCount,
    contextFilePaths,
    ruleCount,
    conditionalRules,
    // See the field's doc comment: reported only when something was dropped.
    ...(ignoredExtensionRules.length > 0 ? { ignoredExtensionRules } : {}),
    projectRoot: effectiveRoot,
  };

  if (!hasUnreadableFile) {
    let withinWatchLimit = watchedPaths.size <= HIERARCHICAL_MAX_WATCHED_PATHS;
    if (withinWatchLimit && !options.explicitOnly) {
      const rulesRoots: string[] = [path.join(globalQwenDir, 'rules')];
      if (folderTrust) {
        const projectQwenDir = path.join(effectiveRoot, QWEN_DIR);
        watchedPaths.add(projectQwenDir);
        rulesRoots.push(path.join(projectQwenDir, 'rules'));
      }
      for (const extRule of options.extensionRuleSources ?? []) {
        rulesRoots.push(path.resolve(extRule.dir));
      }
      for (const rulesRoot of rulesRoots) {
        if (
          !(await collectDirectoryTreePathsForWatch(
            rulesRoot,
            watchedPaths,
            HIERARCHICAL_MAX_WATCHED_PATHS,
          ))
        ) {
          withinWatchLimit = false;
          break;
        }
      }
    }
    if (withinWatchLimit) {
      await storeHierarchicalMemorySnapshot(
        cacheKey,
        watchedPaths,
        recordedNotifications,
        response,
        loadStartedAtMs,
        Date.now(),
        currentWorkingDirectory,
      );
    }
  }

  return response;
}
