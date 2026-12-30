/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Part, PartListUnion } from '@google/genai';
import type { Config } from '../config/config.js';
import type { PermissionManager } from '../permissions/permission-manager.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import { isFileAccessDeniedByPrivilegeDrop } from '../services/privilege-drop-file-access.js';
import { ToolNames } from './tool-names.js';
import { getErrorMessage, isAbortError } from '../utils/errors.js';
import type {
  FileType,
  ProcessedFileReadResult,
  ProcessSingleFileContentOptions,
} from '../utils/fileUtils.js';
import {
  detectFileType,
  isCacheableReadResult,
  processSingleFileContent,
} from '../utils/fileUtils.js';
import { hasVerifiableInode } from '../utils/file-identity.js';
import { getFolderStructure } from '../utils/getFolderStructure.js';
import { openNoFollow } from '../utils/no-follow-open.js';

/**
 * Options for reading multiple files.
 */
export interface ReadManyFilesOptions {
  /**
   * An array of file or directory paths to read.
   * Paths are relative to the project root.
   */
  paths: string[];

  /**
   * Optional AbortSignal for cancellation support.
   */
  signal?: AbortSignal;

  /**
   * When true and the vision bridge is enabled, keep images inline for a
   * text-only model (instead of an "unsupported" note) so the bridge can
   * transcribe them. Set only by the interactive `@`-resolution path, not by
   * the agent `read_many_files` tool.
   */
  preserveUnsupportedImageForBridge?: boolean;

  /**
   * File identities captured after caller-side workspace/ignore validation.
   * Matching paths are rechecked immediately before and after reading so a
   * replaced symlink or file is dropped instead of entering model context.
   */
  validatedPathIdentities?: ReadonlyMap<string, ReadManyFilesPathIdentity>;

  /**
   * User-facing labels for canonical paths. Callers that validate a realpath'd
   * target can keep the original @ reference in content delimiters.
   */
  displayPaths?: ReadonlyMap<string, string>;
}

export interface ReadManyFilesPathIdentity {
  dev: number;
  ino: number;
}

/**
 * Information about a single file that was read.
 */
export interface FileReadInfo {
  /** Absolute path to the file */
  filePath: string;
  /** Content of the file (string for text, Part for images/PDFs) */
  content: PartListUnion;
  /** Whether this is a directory listing rather than file content */
  isDirectory: boolean;
  /**
   * Error message when the read failed (e.g. missing pdftotext,
   * password-protected PDF, file too large). When present, `content`
   * holds the user-facing guidance string that was surfaced to the LLM,
   * and callers should render this entry as a failed read rather than a
   * successful one.
   */
  error?: string;
}

/**
 * Result from reading multiple files.
 */
export interface ReadManyFilesResult {
  /**
   * Content parts ready for LLM consumption.
   * For text files, content is concatenated with separators.
   * For images/PDFs, includes inline data parts.
   */
  contentParts: PartListUnion;

  /**
   * Individual file results with paths and content.
   * Used for recording each file read as a separate tool result.
   */
  files: FileReadInfo[];

  /**
   * Error message if an error occurred during file search.
   */
  error?: string;
}

export const REFERENCED_FILES_HEADER =
  '\n--- Content from referenced files ---';
export const REFERENCED_FILES_TERMINATOR = '\n--- End of content ---';

/**
 * Upper bound on the size of a file we will snapshot-copy for a validated
 * read. Files larger than this are always rejected by the downstream
 * `processSingleFileContent` inline-data caps (100 MB for images, ≤ 10 MB
 * for other binary types), so copying them to a temp file is wasted I/O.
 */
const SNAPSHOT_MAX_SIZE_BYTES = 100 * 1024 * 1024; // 100 MB

/**
 * Reads content from multiple files and directories specified by paths.
 *
 * For directories, returns the folder structure.
 * For text files, concatenates their content into a single string with separators.
 * For image and PDF files, returns base64-encoded data.
 *
 * @param config - The runtime configuration
 * @param options - Options for file reading (paths, filters, signal)
 * @returns Result containing content parts and processed files
 *
 * NOTE: This utility is invoked only by explicit user-triggered file reads.
 * Do not apply workspace filters or path restrictions here.
 */
export async function readManyFiles(
  config: Config,
  options: ReadManyFilesOptions,
): Promise<ReadManyFilesResult> {
  const {
    paths: inputPatterns,
    preserveUnsupportedImageForBridge,
    signal,
    validatedPathIdentities,
    displayPaths,
  } = options;

  const seenFiles = new Set<string>();
  const contentParts: Part[] = [];
  const files: FileReadInfo[] = [];

  try {
    const projectRoot = config.getProjectRoot();
    const permissionManager = config.getPermissionManager?.();

    for (const rawPattern of inputPatterns) {
      signal?.throwIfAborted();
      const normalizedPattern = rawPattern.replace(/\\/g, '/');
      const fullPath = path.resolve(projectRoot, normalizedPattern);
      const displayPath = displayPaths?.get(fullPath) ?? fullPath;
      const validatedIdentity = validatedPathIdentities?.get(fullPath);
      if (validatedPathIdentities && !validatedIdentity) continue;
      if (await isReadManyPathDenied(permissionManager, fullPath, false)) {
        continue;
      }
      if (validatedIdentity && !hasVerifiableInode(validatedIdentity.ino)) {
        if (!seenFiles.has(fullPath)) {
          seenFiles.add(fullPath);
          const { contentParts: errorParts, info } = createFileReadErrorResult(
            displayPath,
            'Validated file identity is unavailable on this filesystem (inode is 0).',
          );
          contentParts.push(...errorParts);
          files.push(info);
        }
        continue;
      }
      if (
        validatedIdentity &&
        !(await matchesValidatedPathIdentity(fullPath, validatedIdentity))
      ) {
        continue;
      }
      const stats = fs.existsSync(fullPath) ? fs.statSync(fullPath) : null;

      if (stats?.isDirectory()) {
        if (await isReadManyPathDenied(permissionManager, fullPath, true)) {
          continue;
        }
        const { contentParts: dirParts, info } = await readDirectory(
          config,
          fullPath,
          displayPath,
          signal,
        );
        if (
          validatedIdentity &&
          !(await matchesValidatedPathIdentity(fullPath, validatedIdentity))
        ) {
          continue;
        }
        contentParts.push(...dirParts);
        files.push(info);
        continue;
      }

      if (stats?.isFile() && !seenFiles.has(fullPath)) {
        seenFiles.add(fullPath);
        let shouldUseTextHandle = false;
        let shouldSnapshot = false;
        let validatedFileType: FileType | undefined;
        if (validatedIdentity) {
          const standardFileSystem =
            config.getFileSystemService() instanceof StandardFileSystemService;
          const fileType = await detectFileType(fullPath);
          validatedFileType = fileType;
          shouldUseTextHandle = standardFileSystem && fileType === 'text';
          shouldSnapshot =
            !shouldUseTextHandle &&
            (standardFileSystem || fileType !== 'text') &&
            stats.size <= SNAPSHOT_MAX_SIZE_BYTES;
        }
        const snapshot = shouldSnapshot
          ? await snapshotValidatedFile(fullPath, validatedIdentity!, signal)
          : undefined;
        if (shouldSnapshot && !snapshot) continue;
        let readResult;
        const validateAfterRead =
          validatedIdentity && !snapshot && !shouldUseTextHandle
            ? () => matchesValidatedPathIdentity(fullPath, validatedIdentity)
            : undefined;
        if (shouldUseTextHandle) {
          try {
            readResult = await readValidatedTextFileContent(
              config,
              fullPath,
              validatedIdentity!,
              preserveUnsupportedImageForBridge,
              signal,
              displayPath,
            );
          } catch (error) {
            if (signal?.aborted || isAbortError(error)) throw error;
            const errorMessage = getErrorMessage(error);
            readResult = createFileReadErrorResult(displayPath, errorMessage);
          }
        } else {
          try {
            readResult = await readFileContent(
              config,
              snapshot?.filePath ?? fullPath,
              preserveUnsupportedImageForBridge,
              signal,
              displayPath,
              snapshot?.stats,
              validateAfterRead,
              !snapshot && validatedFileType
                ? { fileType: validatedFileType }
                : undefined,
              fullPath,
            );
          } finally {
            await snapshot?.cleanup();
          }
        }
        if (readResult) {
          contentParts.push(...readResult.contentParts);
          files.push(readResult.info);
        }
      }
    }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) {
      throw error;
    }
    const errorMessage = `Error during file search: ${getErrorMessage(error)}`;
    return {
      contentParts: [errorMessage],
      files: [],
      error: errorMessage,
    };
  }

  if (contentParts.length > 0) {
    contentParts.unshift({ text: REFERENCED_FILES_HEADER });
    contentParts.push({ text: REFERENCED_FILES_TERMINATOR });
  } else {
    contentParts.push({
      text: 'No files matching the criteria were found or all were skipped.',
    });
  }

  return { contentParts: contentParts as PartListUnion, files };
}

async function readValidatedTextFileContent(
  config: Config,
  filePath: string,
  expected: ReadManyFilesPathIdentity,
  preserveUnsupportedImage = false,
  signal: AbortSignal | undefined,
  displayPath: string,
): ReturnType<typeof readFileContent> {
  // Where O_NOFOLLOW does not exist (Windows) the helper compensates with
  // an lstat/open/fstat identity check instead of collapsing to a plain
  // open that follows symlinks (#8227); the validated-identity re-check
  // below remains the second layer.
  const source = await openNoFollow(filePath);
  try {
    const stats = await source.stat();
    if (!fileStatsMatchValidatedIdentity(stats, expected)) {
      return null;
    }
    return await readFileContent(
      config,
      filePath,
      preserveUnsupportedImage,
      signal,
      displayPath,
      stats,
      undefined,
      {
        textFileHandle: source,
        textFileStats: stats,
        textFileMaxScanBytes: Math.max(1, stats.size),
      },
      filePath,
    );
  } finally {
    await source.close();
  }
}

async function matchesValidatedPathIdentity(
  filePath: string,
  expected: ReadManyFilesPathIdentity,
): Promise<boolean> {
  try {
    const canonicalPath = await fs.promises.realpath(filePath);
    if (canonicalPath !== filePath) return false;
    const stats = await fs.promises.stat(canonicalPath);
    return statsMatchValidatedIdentity(stats, expected);
  } catch {
    return false;
  }
}

function statsMatchValidatedIdentity(
  stats: fs.Stats,
  expected: ReadManyFilesPathIdentity,
): boolean {
  return (
    hasVerifiableInode(stats.ino) &&
    stats.dev === expected.dev &&
    stats.ino === expected.ino
  );
}

function fileStatsMatchValidatedIdentity(
  stats: fs.Stats,
  expected: ReadManyFilesPathIdentity,
): boolean {
  return stats.isFile() && statsMatchValidatedIdentity(stats, expected);
}

async function snapshotValidatedFile(
  filePath: string,
  expected: ReadManyFilesPathIdentity,
  signal?: AbortSignal,
): Promise<
  | {
      filePath: string;
      stats: fs.Stats;
      cleanup: () => Promise<void>;
    }
  | undefined
> {
  let snapshotDir: string | undefined;
  let result:
    | { filePath: string; stats: fs.Stats; cleanup: () => Promise<void> }
    | undefined;
  try {
    signal?.throwIfAborted();
    // See readValidatedTextFileContent: the helper keeps the no-follow
    // guarantee on platforms without O_NOFOLLOW (#8227).
    const source = await openNoFollow(filePath);
    try {
      const stats = await source.stat();
      if (!fileStatsMatchValidatedIdentity(stats, expected)) {
        return undefined;
      }
      if (stats.size > SNAPSHOT_MAX_SIZE_BYTES) {
        return undefined;
      }

      snapshotDir = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), 'qwen-validated-read-'),
      );
      const snapshotPath = path.join(snapshotDir, path.basename(filePath));
      const target = await fs.promises.open(
        snapshotPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
        0o600,
      );
      try {
        const buffer = Buffer.allocUnsafe(64 * 1024);
        let sourcePosition = 0;
        while (sourcePosition < stats.size) {
          signal?.throwIfAborted();
          const remaining = stats.size - sourcePosition;
          const { bytesRead } = await source.read(
            buffer,
            0,
            Math.min(buffer.length, remaining),
            sourcePosition,
          );
          if (bytesRead === 0) return undefined;
          let written = 0;
          while (written < bytesRead) {
            const writeResult = await target.write(
              buffer,
              written,
              bytesRead - written,
            );
            written += writeResult.bytesWritten;
          }
          sourcePosition += bytesRead;
        }
        const growthProbe = Buffer.allocUnsafe(1);
        const { bytesRead: extraBytes } = await source.read(
          growthProbe,
          0,
          1,
          sourcePosition,
        );
        if (extraBytes !== 0) return undefined;
      } finally {
        await target.close();
      }
      result = {
        filePath: snapshotPath,
        stats,
        cleanup: () =>
          fs.promises.rm(snapshotDir!, { recursive: true, force: true }),
      };
      return result;
    } finally {
      await source.close();
    }
  } catch (error) {
    result = undefined;
    if (signal?.aborted || isAbortError(error)) throw error;
    return undefined;
  } finally {
    if (snapshotDir && !result) {
      await fs.promises.rm(snapshotDir, { recursive: true, force: true });
    }
  }
}

async function isReadManyPathDenied(
  permissionManager:
    | Partial<Pick<PermissionManager, 'evaluate' | 'isFileReadDenied'>>
    | null
    | undefined,
  fullPath: string,
  isDirectory: boolean,
): Promise<boolean> {
  if (isFileAccessDeniedByPrivilegeDrop(fullPath, 'read')) {
    return true;
  }
  if (!permissionManager) {
    return false;
  }
  if (!isDirectory && permissionManager.isFileReadDenied?.(fullPath)) {
    return true;
  }
  if (typeof permissionManager.evaluate === 'function') {
    const toolName = isDirectory ? ToolNames.LS : ToolNames.READ_FILE;
    if (
      (await permissionManager.evaluate({ toolName, filePath: fullPath })) ===
      'deny'
    ) {
      return true;
    }
    if (
      isDirectory &&
      (await permissionManager.evaluate({
        toolName: ToolNames.READ_FILE,
        filePath: path.join(fullPath, '__dir_probe__'),
      })) === 'deny'
    ) {
      return true;
    }
  }
  return false;
}

async function readDirectory(
  config: Config,
  directoryPath: string,
  displayPath = directoryPath,
  signal?: AbortSignal,
): Promise<{ contentParts: Part[]; info: FileReadInfo }> {
  signal?.throwIfAborted();
  const permissionManager = config.getPermissionManager?.();
  const structure = await getFolderStructure(directoryPath, {
    fileService: config.getFileService(),
    fileFilteringOptions: config.getFileFilteringOptions(),
    ...(permissionManager ? { permissionManager } : {}),
  });
  signal?.throwIfAborted();

  const contentParts: Part[] = [
    { text: `\nContent from ${displayPath}:\n` },
    { text: structure },
  ];

  return {
    contentParts,
    info: {
      filePath: displayPath,
      content: structure,
      isDirectory: true,
    },
  };
}

function createFileReadErrorResult(
  displayPath: string,
  errorMessage: string,
): { contentParts: Part[]; info: FileReadInfo } {
  const content = `Error reading ${displayPath}: ${errorMessage}`;
  return {
    contentParts: [
      { text: `\nContent from ${displayPath}:\n` },
      { text: content },
    ],
    info: {
      filePath: displayPath,
      content,
      isDirectory: false,
      error: errorMessage,
    },
  };
}

async function readFileContent(
  config: Config,
  filePath: string,
  preserveUnsupportedImage = false,
  signal?: AbortSignal,
  displayPath = filePath,
  validatedStats?: fs.Stats,
  validateAfterRead?: () => Promise<boolean>,
  processOptions?: Pick<
    ProcessSingleFileContentOptions,
    'textFileHandle' | 'textFileStats' | 'textFileMaxScanBytes' | 'fileType'
  >,
  canonicalPath?: string,
): Promise<{ contentParts: Part[]; info: FileReadInfo } | null> {
  try {
    const fileReadResult = await processSingleFileContent(filePath, config, {
      preserveUnsupportedImage,
      ...(signal !== undefined ? { signal } : {}),
      largePdfBehavior: 'reference',
      displayPath,
      ...processOptions,
    });
    if (validatedStats && fileReadResult.stats) {
      fileReadResult.stats = validatedStats;
    }
    if (validateAfterRead && !(await validateAfterRead())) {
      return null;
    }

    const prefixText: Part = { text: `\nContent from ${displayPath}:\n` };

    // Surface any error produced by processSingleFileContent instead of
    // silently skipping the file. This preserves actionable guidance
    // (e.g. "pdftotext is not installed, install poppler-utils...",
    // password-protected PDFs, file-too-large) across batch reads.
    if (fileReadResult.error) {
      const errorText =
        typeof fileReadResult.llmContent === 'string'
          ? fileReadResult.llmContent
          : `Failed to read ${displayPath}: ${fileReadResult.error}`;
      return {
        contentParts: [prefixText, { text: errorText }],
        info: {
          filePath: displayPath,
          content: errorText,
          isDirectory: false,
          error: fileReadResult.error,
        },
      };
    }

    // Record the successful read in the session FileReadCache so a later
    // Edit / WriteFile on an `@`-attached file passes prior-read enforcement
    // without a redundant read_file (issue #6289). Key by the canonical
    // (resolved) path — not the display alias — because Edit / WriteFile
    // looks up the cache by canonical path.
    recordAttachedFileRead(config, canonicalPath ?? filePath, fileReadResult);

    if (typeof fileReadResult.llmContent === 'string') {
      let fileContentForLlm = '';
      if (
        fileReadResult.isTruncated &&
        fileReadResult.linesShown &&
        fileReadResult.originalLineCount !== undefined
      ) {
        const [start, end] = fileReadResult.linesShown!;
        const total = fileReadResult.originalLineCount!;
        const totalLabel =
          fileReadResult.originalLineCountExact === false
            ? `at least ${total}`
            : total;
        fileContentForLlm = `Showing lines ${start}-${end} of ${totalLabel} total lines.\n---\n${fileReadResult.llmContent}`;
      } else {
        fileContentForLlm = fileReadResult.llmContent;
      }
      const contentParts: Part[] = [prefixText, { text: fileContentForLlm }];
      return {
        contentParts,
        info: {
          filePath: displayPath,
          content: fileContentForLlm,
          isDirectory: false,
        },
      };
    }

    // For binary files (images, PDFs), add prefix text before the media
    // part(s). A page-rendered PDF yields an array of image parts (plus an
    // optional truncation note), so flatten it after the prefix.
    const mediaParts = fileReadResult.llmContent;
    const contentParts: Part[] = Array.isArray(mediaParts)
      ? [prefixText, ...(mediaParts as Part[])]
      : [prefixText, mediaParts];
    return {
      contentParts,
      info: {
        filePath: displayPath,
        content: fileReadResult.llmContent,
        isDirectory: false,
      },
    };
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) {
      throw error;
    }
    return null;
  }
}

/**
 * Record an `@`-attached file read in the session {@link FileReadCache} so a
 * later Edit / WriteFile on the same file passes prior-read enforcement
 * without the model re-reading it via `read_file` (issue #6289). Without
 * this, `@`-mentions loaded content into context but never touched the
 * cache, so `checkPriorRead` saw `unknown` and rejected the edit with
 * `EDIT_REQUIRES_PRIOR_READ`.
 *
 * Although `@`-mentions pass no explicit offset / limit / pages,
 * `processSingleFileContent` applies `config.getTruncateToolOutputLines()`
 * as a default cap, so large attachments can still be truncated and
 * `full` may be `false` — mirroring `read-file.ts` so the two read paths
 * agree on what Edit / WriteFile may mutate. Binary media
 * (image / audio / native PDF) omit `stats` from the read result and are
 * skipped here; a later Edit on them is still correctly rejected as a
 * non-text payload by prior-read enforcement.
 *
 * Guards mirror `grepReadTracking.ts`: no-op when the cache is disabled or
 * unavailable, matching the other utility that records reads outside the
 * `read_file` tool.
 */
function recordAttachedFileRead(
  config: Config,
  filePath: string,
  result: ProcessedFileReadResult,
): void {
  if (config.getFileReadCacheDisabled?.()) {
    return;
  }
  const cache = config.getFileReadCache?.();
  if (!cache || !result.stats) {
    return;
  }
  const cacheable = isCacheableReadResult(result);
  cache.recordRead(filePath, result.stats, {
    full: !result.isTruncated,
    cacheable,
  });
}
