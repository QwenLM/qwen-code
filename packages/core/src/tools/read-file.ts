/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { makeRelative, shortenPath, unescapePath } from '../utils/paths.js';
import type {
  ToolInvocation,
  ToolLocation,
  ToolResult,
  ToolResultDisplay,
} from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import {
  codeModeFields,
  getCurrentToolCallSource,
} from '../code-mode/tool-call-runtime.js';
import type { ReadFileMediaLimits } from '../utils/inline-media.js';
import { ToolErrorType } from './tool-error.js';

import type { PartListUnion, FunctionDeclaration } from '@google/genai';
import type { PermissionDecision } from '../permissions/types.js';
import {
  processSingleFileContent,
  getFileReadErrorResult,
  getSpecificMimeType,
  isCacheableReadResult,
  type PDFVisionBridgeCandidate,
  type ProcessedFileReadResult,
} from '../utils/fileUtils.js';
import {
  FileReadOpenError,
  type FileReadSource,
} from '../utils/file-read-source.js';
import { parsePDFPageRange, PDF_MAX_PAGES_PER_READ } from '../utils/pdf.js';
import type { Config } from '../config/config.js';
import type { InputModalities } from '../core/contentGenerator.js';
import { FileOperation } from '../telemetry/metrics.js';
import { getProgrammingLanguage } from '../telemetry/telemetry-utils.js';
import { logFileOperation } from '../telemetry/loggers.js';
import { FileOperationEvent } from '../telemetry/types.js';
import { isAnyAutoMemPath } from '../memory/paths.js';
import { memoryFreshnessNote } from '../memory/memoryAge.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import {
  getFileReadDefaultPermission,
  resolveFileReadApprovalPaths,
} from './file-read-permission.js';
import {
  formatVisionBridgeNotice,
  runVisionBridge,
  shouldRunVisionBridge,
  type VisionBridgeNoticeDisplay,
  type VisionBridgePdfSourceContext,
} from '../services/visionBridge/vision-bridge-service.js';
import {
  hasImageParts,
  normalizeParts,
  splitImageParts,
} from '../services/visionBridge/image-part-utils.js';

const debugLogger = createDebugLogger('READ_FILE_CACHE');

/**
 * Parameters for the ReadFile tool
 */
export interface ReadFileToolParams {
  /**
   * The absolute path to the file to read
   */
  file_path: string;

  /**
   * The line number to start reading from (optional)
   */
  offset?: number | null;

  /**
   * The number of lines to read (optional)
   */
  limit?: number | null;

  /**
   * For PDF files, the page range to extract as text (e.g. "1-5", "3", "10-20").
   * Pages are 1-indexed. Open-ended ranges like "3-" are not supported.
   */
  pages?: string | null;
}

class ReadFileToolInvocation extends BaseToolInvocation<
  ReadFileToolParams,
  ToolResult
> {
  private recordedStats: Stats | undefined;
  private readApproval?: {
    fileSystem: StandardFileSystemService;
    withReadFile: StandardFileSystemService['withReadFile'];
    openPath: string;
    policyPath: string;
  };

  constructor(
    private config: Config,
    params: ReadFileToolParams,
    private readonly mediaLimits?: ReadFileMediaLimits,
  ) {
    super(params);
  }

  getDescription(): string {
    const relativePath = makeRelative(
      this.params.file_path,
      this.config.getTargetDir(),
    );
    const shortPath = shortenPath(relativePath);

    if (this.params.pages) {
      return `${shortPath} (pages ${this.params.pages})`;
    }

    const offset = this.params.offset ?? undefined;
    const limit = this.params.limit ?? undefined;
    if (offset !== undefined && limit !== undefined) {
      return `${shortPath} (lines ${offset + 1}-${offset + limit})`;
    } else if (offset !== undefined) {
      return `${shortPath} (from line ${offset + 1})`;
    } else if (limit !== undefined) {
      return `${shortPath} (first ${limit} lines)`;
    }

    return shortPath;
  }

  override toolLocations(): ToolLocation[] {
    return [
      { path: this.params.file_path, line: this.params.offset ?? undefined },
    ];
  }

  /**
   * Returns 'ask' for paths outside the workspace/temp/userSkills directories,
   * so that external file reads require user confirmation.
   */
  override getDefaultPermission(): Promise<PermissionDecision> {
    if (this.config.getFileSystemService().textFileIo)
      return Promise.resolve('ask');
    return Promise.resolve(
      getFileReadDefaultPermission(this.config, this.params.file_path),
    );
  }

  getResolvedReadApprovalPath(): string | undefined {
    const fileSystem = this.config.getFileSystemService();
    const withReadFile = fileSystem.withReadFile;
    if (!(fileSystem instanceof StandardFileSystemService) || !withReadFile) {
      return undefined;
    }
    const approval = this.readApproval;
    if (approval) {
      return approval.fileSystem === fileSystem &&
        approval.withReadFile === withReadFile
        ? approval.policyPath
        : undefined;
    }
    const paths = resolveFileReadApprovalPaths(this.params.file_path);
    if (!paths) return undefined;
    this.readApproval = { ...paths, fileSystem, withReadFile };
    return paths.policyPath;
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    signal.throwIfAborted();
    this.recordedStats = undefined;
    const cacheGeneration = this.config.getFileReadCache().getClearGeneration();
    const fileSystem = this.config.getFileSystemService();
    const approval = this.readApproval;
    if (approval) {
      const paths =
        fileSystem === approval.fileSystem &&
        fileSystem.withReadFile === approval.withReadFile
          ? resolveFileReadApprovalPaths(this.params.file_path)
          : undefined;
      if (
        !paths ||
        paths.openPath !== approval.openPath ||
        paths.policyPath !== approval.policyPath
      ) {
        const message =
          'The path or file service changed after permission was checked. Retry the read.';
        return {
          llmContent: message,
          returnDisplay: message,
          error: { message, type: ToolErrorType.EXECUTION_DENIED },
        };
      }
    }
    if (!fileSystem.withReadFile)
      return this.executeContent(signal, cacheGeneration);
    try {
      const result = await fileSystem.withReadFile(
        {
          path: approval?.openPath ?? path.resolve(this.params.file_path),
          mediaDelivery: this.config.isOmniEnabled?.() ? 'omni' : 'inline',
          signal,
        },
        (source) => this.executeContent(signal, cacheGeneration, source),
      );
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (
        !this.config.getFileReadCacheDisabled() &&
        this.recordedStats &&
        this.config.getFileReadCache().getClearGeneration() === cacheGeneration
      ) {
        this.config.getFileReadCache().invalidate(this.recordedStats);
      }
      signal.throwIfAborted();
      if (!(error instanceof FileReadOpenError)) throw error;
      const result = getFileReadErrorResult(
        error.cause,
        this.params.file_path,
        this.config.getTargetDir(),
      );
      return {
        llmContent: result.llmContent,
        returnDisplay: this.toToolResultDisplay(result, 'Error reading file'),
        error: { message: result.error, type: result.errorType },
      };
    }
  }

  private async executeContent(
    signal: AbortSignal,
    cacheGeneration: number,
    source?: FileReadSource,
  ): Promise<ToolResult> {
    signal.throwIfAborted();
    const absPath = path.resolve(this.params.file_path);
    const contentPath = source?.kind === 'path' ? source.path : absPath;
    const projectRoot = this.config.getTargetDir();
    // Auto-memory files (AGENTS.md and friends under the auto-memory
    // root) get a per-read freshness `<system-reminder>` prepended in
    // the slow path — the signal that tells the model to treat the
    // contents as a point-in-time snapshot. Returning the
    // file_unchanged placeholder would skip that prepend, silently
    // dropping the staleness warning for the rest of the session.
    // These files are small; re-emit them on every read.
    const isAutoMem =
      !this.config.getFileSystemService().textFileIo &&
      isAnyAutoMemPath(
        absPath,
        projectRoot,
        this.config.getProjectMemoryOwner?.(),
      );
    // The cache can be disabled at the Config level (escape hatch for
    // sessions where the "model has already seen the prior tool result"
    // assumption breaks down — e.g. after context compaction or
    // transcript transformation). When disabled we bypass both the
    // fast-path lookup and the post-read record so behaviour matches
    // the pre-cache implementation byte-for-byte.
    //
    // Auto-memory files are *recorded* in the cache (so prior-read
    // enforcement on Edit / WriteFile recognises them as read) but
    // never serve the file_unchanged placeholder — those files own a
    // per-read freshness `<system-reminder>` that must be re-emitted
    // on every read.
    const cacheEnabled = !this.config.getFileReadCacheDisabled();
    const nestedRead = getCurrentToolCallSource()?.kind === 'code_mode';
    const useFastPath = cacheEnabled && !isAutoMem && !nestedRead;
    const cache = this.config.getFileReadCache();
    // A request-level "full" Read asks for the whole file: no offset,
    // no limit, no PDF page range. The cache entry is only marked as
    // full later if the produced content was not truncated.
    const isFullRead =
      this.params.offset === undefined &&
      this.params.limit === undefined &&
      this.params.pages === undefined;

    // Descriptor reads reuse admission metadata. Pathname reads stat here
    // for the cache; a failure falls through to the content pipeline.
    let stats: Stats | undefined =
      source?.kind === 'descriptor' ? source.stats : undefined;
    try {
      stats ??= await fs.stat(contentPath);
    } catch (err) {
      debugLogger.debug('stat-failed', {
        path: absPath,
        code: (err as NodeJS.ErrnoException).code,
      });
    }
    signal.throwIfAborted();

    if (
      useFastPath &&
      stats &&
      this.params.pages === undefined &&
      cache.getClearGeneration() === cacheGeneration
    ) {
      const status = cache.check(stats);
      if (
        status.state === 'fresh' &&
        status.entry.lastReadAt !== undefined &&
        status.entry.lastReadCacheable &&
        (status.entry.lastWriteAt === undefined ||
          status.entry.lastReadAt > status.entry.lastWriteAt)
      ) {
        const entry = status.entry;
        // Full reads quote the sticky whole-file view; ranged reads quote
        // only the exact offset/limit the last read produced. Both halves
        // require that view still in history (issue #4239: idle
        // microcompaction disarms the resident flags when it blanks the
        // result).
        const hit = isFullRead
          ? entry.lastReadWasFull && entry.readResidentInHistory
          : entry.lastReadRangeResident &&
            entry.lastReadRange !== undefined &&
            entry.lastReadRange.offset === (this.params.offset ?? 0) &&
            entry.lastReadRange.limit === (this.params.limit ?? undefined);
        if (hit) {
          debugLogger.debug('hit', { path: absPath });
          return this.unchangedResult(absPath);
        }
      }
      debugLogger.debug('miss', { path: absPath, state: status.state });
    }

    const prepareForVisionBridge = shouldRunVisionBridge(this.config);
    let result = await processSingleFileContent(
      this.params.file_path,
      this.config,
      {
        offset: this.params.offset ?? undefined,
        limit: this.params.limit ?? undefined,
        pages: this.params.pages ?? undefined,
        preserveUnsupportedImage: prepareForVisionBridge,
        preparePdfForVisionBridge: prepareForVisionBridge,
        signal,
        mediaLimits: this.mediaLimits,
        readSource: source,
      },
    );
    signal.throwIfAborted();

    if (result.pdfVisionBridgeCandidate) {
      result = await this.transcribePdfCandidate(result, signal);
    }

    if (result.error) {
      return {
        llmContent: result.llmContent,
        returnDisplay: this.toToolResultDisplay(result, 'Error reading file'),
        error: {
          message: result.error,
          type: result.errorType,
        },
      };
    }

    // Record a cache entry so that subsequent identical Reads can hit
    // the file_unchanged fast-path, and so prior-read enforcement on
    // Edit / WriteFile can recognise the read.
    //
    // Two independent flags are recorded:
    //
    //  - `cacheable` — whether the content is plain text (not binary /
    //    image / audio / video / PDF / notebook). This is the flag
    //    `priorReadEnforcement.ts` consults to decide whether the
    //    model has seen a payload that Edit / WriteFile can mutate as
    //    text. It must NOT include "was the read truncated", because
    //    a truncated text read still produced text — bundling those
    //    two concerns is what produced the issue #3964 regression
    //    where a partial Read of a regular `.kt` / `.cpp` / `.py`
    //    file caused the next Edit to be rejected with the
    //    misleading "binary / image / audio / video / PDF / notebook
    //    payload" error.
    //
    //  - `full` — whether the model has seen every byte of the
    //    current file. This now gates ONLY the file_unchanged
    //    fast-path; PR #4002 removed WriteFile's `requireFullRead`
    //    (the truncate-tool-output limit made "fully read" an
    //    impossible precondition on files past the limit, deadlocking
    //    issue #3945). A "full" Read at the request level (no
    //    offset / limit / pages) only counts as full at the cache
    //    level if the produced content was not truncated, otherwise
    //    the model only saw the head and a follow-up `file_unchanged`
    //    placeholder would falsely imply "you've already seen
    //    everything". NotebookEdit also requires this flag so a
    //    truncated notebook render does not authorize structured writes
    //    against unseen cells.
    //
    // Descriptor reads record the metadata captured on admission; pathname
    // reads use the stat inside `processSingleFileContent`. Both are surfaced
    // via `result.stats` and refer to the content source used for the read.
    // Falling back to a post-read re-stat would describe a possibly-
    // mutated file rather than the file the read returned: a write
    // landing between the read and the post-stat would let the cache
    // record fingerprint Y for content the model only saw at X, and
    // a follow-up Edit would pass enforcement (`fresh + full +
    // cacheable @ Y`) against bytes the model never legitimately saw.
    //
    // Race residue: the internal-stat-to-actual-read window is still
    // a few microseconds wide. Closing it completely needs a content
    // hash on the read pipeline (deferred follow-up — see Risk
    // section in the PR description).
    if (
      cacheEnabled &&
      (result.stats ?? stats) &&
      cache.getClearGeneration() === cacheGeneration
    ) {
      const cacheable = isCacheableReadResult(result);
      const recordStats: Stats = result.stats ?? stats!;
      cache.recordRead(absPath, recordStats, {
        full: isFullRead && !result.isTruncated,
        cacheable,
        // An empty body (offset past EOF) carries only a diagnostic the
        // model should get again, so it is never a quotable view.
        range:
          isFullRead ||
          this.params.pages !== undefined ||
          result.llmContent === ''
            ? undefined
            : {
                offset: this.params.offset ?? 0,
                limit: this.params.limit ?? undefined,
              },
      });
      this.recordedStats = recordStats;
      // Reading into a program does not prove the full text reached history.
      if (nestedRead) cache.markReadEvictedFromHistory(recordStats);
    }

    let llmContent: PartListUnion;
    if (
      result.isTruncated &&
      result.linesShown &&
      result.originalLineCount !== undefined
    ) {
      const [start, end] = result.linesShown!;
      const total = result.originalLineCount!;
      const totalLabel =
        result.originalLineCountExact === false ? `at least ${total}` : total;
      llmContent = `Showing lines ${start}-${end} of ${totalLabel} total lines.\n\n---\n\n${result.llmContent}`;
    } else if (result.emptyTextRange) {
      llmContent = result.returnDisplay;
    } else {
      llmContent = result.llmContent || '';
    }

    // For memory files, prepend a per-file staleness caveat so the model knows
    // the content is a point-in-time snapshot and may be stale.
    if (typeof llmContent === 'string' && isAutoMem) {
      // Reuse the stat from above when we have it; only re-stat as a
      // fallback so memory-file behavior survives a stat failure earlier
      // (which would leave `stats` undefined).
      try {
        const memStat = stats ?? (await fs.stat(contentPath));
        const note = memoryFreshnessNote(memStat.mtimeMs);
        if (note) {
          llmContent = note + llmContent;
        }
      } catch {
        // Best-effort — if stat fails, omit the note silently.
      }
    }

    const lines =
      typeof result.llmContent === 'string'
        ? result.llmContent.split('\n').length
        : undefined;
    const mimetype = getSpecificMimeType(this.params.file_path);
    const programming_language = getProgrammingLanguage({
      file_path: this.params.file_path,
    });
    logFileOperation(
      this.config,
      new FileOperationEvent(
        ReadFileTool.Name,
        FileOperation.READ,
        lines,
        mimetype,
        path.extname(this.params.file_path),
        programming_language,
      ),
    );

    const toolResult: ToolResult = {
      llmContent,
      // Self-managed paging may have capped this body under a threshold the
      // scheduler never sees; re-reading just to count the dropped part is
      // the allocation the paging avoids, so declare the raw size unknown
      // instead of letting the scheduler measure the capped body (#13652 R5-1).
      ...(result.isTruncated
        ? { rawOutputSize: null, truncatedByProducer: true }
        : {}),
      returnDisplay: this.toToolResultDisplay(result),
    };
    if (this.mediaLimits) {
      // Reading caps media bytes; the transport budget also includes metadata.
      const media = normalizeParts(llmContent).filter(
        (part) => part.inlineData !== undefined,
      );
      if (
        media.length > 0 &&
        (media.reduce(
          (sum, part) => sum + (part.inlineData?.data?.length ?? 0),
          0,
        ) > this.mediaLimits.maxInlineMediaBase64Bytes ||
          Buffer.byteLength(JSON.stringify(toolResult), 'utf8') >
            this.mediaLimits.maxMediaResultBytes)
      ) {
        const message =
          "File exceeds the inline media result byte limit. For PDFs, use 'pages' with a narrower range; otherwise use a smaller file.";
        return {
          llmContent: message,
          returnDisplay: message,
          error: { message, type: ToolErrorType.FILE_TOO_LARGE },
        };
      }
    }
    const totalLines = result.originalLineCount;
    return {
      ...toolResult,
      ...(result.codeModeData && { codeModeData: result.codeModeData }),
      ...(totalLines !== undefined &&
        typeof result.llmContent === 'string' &&
        codeModeFields(() => {
          const [startLine, endLine] = result.linesShown ?? [1, totalLines];
          return {
            ...((result.linesShown !== undefined || !result.isTruncated) &&
              startLine <= endLine &&
              startLine <= totalLines && {
                startLine,
                endLine: Math.min(endLine, totalLines),
              }),
            totalLines,
            totalLinesExact: result.originalLineCountExact !== false,
            ...(result.nextLineOffset !== undefined && {
              nextOffset: result.nextLineOffset,
            }),
            truncated: result.isTruncated === true,
          };
        })),
    };
  }

  private async transcribePdfCandidate(
    result: ProcessedFileReadResult,
    signal: AbortSignal,
  ): Promise<ProcessedFileReadResult> {
    const candidate = result.pdfVisionBridgeCandidate;
    if (!candidate) return result;

    const { imageParts } = splitImageParts(result.llmContent);
    if (imageParts.length === 0 || !hasImageParts(imageParts)) {
      debugLogger.debug('pdf vision bridge candidate contained no images');
      return this.restorePdfFallback(result, 'Vision bridge could not run.');
    }

    const sourceContext: VisionBridgePdfSourceContext = {
      displayName: candidate.displayName,
      renderedRange: candidate.renderedRange,
      ...(candidate.continuation && {
        continuation: candidate.continuation,
      }),
    };

    try {
      const bridgeResult = await runVisionBridge({
        config: this.config,
        parts: imageParts,
        signal,
        sourceContext,
      });
      signal.throwIfAborted();
      const notice = formatVisionBridgeNotice(bridgeResult);
      if (
        bridgeResult.status === 'ok' &&
        bridgeResult.applied &&
        bridgeResult.parts != null
      ) {
        if (
          bridgeResult.convertedCount !== imageParts.length ||
          bridgeResult.omittedCount !== 0
        ) {
          debugLogger.debug('pdf vision bridge omitted candidate pages');
          return this.restorePdfFallback(
            result,
            `${notice} The transcription was discarded because the bridge did not transcribe every rendered PDF page.`,
          );
        }
        const bridgedParts = normalizeParts(bridgeResult.parts);
        if (
          bridgedParts.some(
            (part) => part.inlineData != null || part.fileData != null,
          )
        ) {
          debugLogger.debug('pdf vision bridge returned media data');
          return this.restorePdfFallback(
            result,
            `${notice} The transcription was discarded because the bridge returned an unsafe media payload.`,
          );
        }
        return {
          ...result,
          llmContent: bridgedParts,
          ...codeModeFields(() => ({
            ...candidate.renderedRange,
            ...(candidate.continuation && {
              nextPage: candidate.continuation.firstPage,
              morePages: candidate.continuation.certainty,
            }),
          })),
          returnDisplay: `${result.returnDisplay} (${this.formatPdfBridgeRange(candidate, 'transcribed')})`,
          pdfVisionBridgeNotice: notice,
          pdfVisionBridgeCandidate: undefined,
        };
      }
      return this.restorePdfFallback(
        result,
        bridgeResult.status === 'ok'
          ? formatVisionBridgeNotice({
              applied: false,
              status: 'failed',
              convertedCount: 0,
              omittedCount: 0,
              ...(bridgeResult.modelId !== undefined && {
                modelId: bridgeResult.modelId,
              }),
              ...(bridgeResult.modelEndpoint !== undefined && {
                modelEndpoint: bridgeResult.modelEndpoint,
              }),
              ...(bridgeResult.egressOccurred !== undefined && {
                egressOccurred: bridgeResult.egressOccurred,
              }),
            })
          : notice,
      );
    } catch (error) {
      signal.throwIfAborted();
      debugLogger.debug(
        `pdf vision bridge failed before replacement: ${String(error instanceof Error ? error.message : error)}`,
      );
      return this.restorePdfFallback(
        result,
        'Vision bridge failed before producing a transcription.',
      );
    }
  }

  private restorePdfFallback(
    result: ProcessedFileReadResult,
    notice: string,
  ): ProcessedFileReadResult {
    const candidate = result.pdfVisionBridgeCandidate;
    if (!candidate) return result;
    const fallback = candidate.fallback;
    return {
      ...result,
      llmContent: fallback.llmContent,
      returnDisplay: `${fallback.returnDisplay} (${this.formatPdfBridgeRange(candidate, 'rendered')})`,
      error: fallback.error,
      errorType: fallback.errorType,
      pdfVisionBridgeNotice: notice,
      pdfVisionBridgeCandidate: undefined,
    };
  }

  private formatPdfBridgeRange(
    candidate: PDFVisionBridgeCandidate,
    action: 'rendered' | 'transcribed',
  ): string {
    const processed = `${action} PDF pages ${candidate.renderedRange.firstPage}-${candidate.renderedRange.lastPage}`;
    if (!candidate.continuation) return processed;
    if (candidate.continuation.certainty === 'known') {
      return `${processed}; remaining pages ${candidate.continuation.firstPage}-${candidate.continuation.lastPage}`;
    }
    const requestedEnd = candidate.continuation.requestedLastPage
      ? ` through page ${candidate.continuation.requestedLastPage}`
      : '';
    return `${processed}; additional pages may exist from page ${candidate.continuation.firstPage}${requestedEnd}`;
  }

  private toToolResultDisplay(
    result: ProcessedFileReadResult,
    fallback = '',
  ): ToolResultDisplay {
    const summary = result.returnDisplay || fallback;
    if (!result.pdfVisionBridgeNotice) return summary;
    const display: VisionBridgeNoticeDisplay = {
      type: 'vision_bridge_notice',
      summary,
      notice: result.pdfVisionBridgeNotice,
    };
    return display;
  }

  /**
   * Build the placeholder ToolResult returned when the cache indicates
   * the file has not changed since the model last read the requested view
   * (the whole file, or the exact offset/limit). The placeholder is
   * intentionally explicit about its assumptions so the model can decide
   * whether to trust it:
   *
   *  1. The content reached the conversation *earlier* — as a Read result,
   *     but also possibly via an `@` attachment or a write_file call, so
   *     the wording must not claim a specific tool_result. If the
   *     conversation has been compacted, summarised, or the model is a
   *     subagent receiving a transformed transcript, that content may no
   *     longer be retrievable — the model should re-read with a
   *     different offset/limit in that case.
   *  2. External mutations the cache cannot observe (shell writes via
   *     run_shell_command, MCP tool writes, other processes touching
   *     the file) will not appear here as `stale`. If the model
   *     suspects drift, it should re-read with a different offset/limit.
   *
   * "Different" is load-bearing: a no-args Read and a repeat of the same
   * offset/limit both satisfy the fast-path again, so only a request
   * shape that differs from the last one escapes it.
   *
   * No `logFileOperation` is emitted on this path: the file_unchanged
   * fast-path bypasses the read pipeline entirely, and the existing
   * `FileOperationEvent` schema has no representation for "served from
   * cache". A dedicated cache-hit metric can be added when telemetry
   * needs visibility into the fast-path's effectiveness.
   */
  private unchangedResult(absPath: string): ToolResult {
    const relativePath = shortenPath(
      makeRelative(absPath, this.config.getTargetDir()),
    );
    const llmContent =
      `Wasted call — file ${relativePath} unchanged since it was last read ` +
      `in this conversation. Refer to that earlier content instead. If you ` +
      `cannot retrieve it (e.g. after context compaction) or suspect the ` +
      `file was modified outside the read/edit tools, re-read with a ` +
      `different offset/limit.`;
    return {
      llmContent,
      returnDisplay: `Unchanged: ${relativePath}`,
    };
  }
}

/**
 * Build the model-facing read_file description, tailored to the model's actual
 * input modalities. Audio/video are advertised — and the "read the clip you
 * just produced" contract stated — ONLY when the selected model can perceive
 * them. A text-only model must not be told it can "watch a video", or it will
 * call read_file expecting to see a clip it cannot ingest (the exact failure
 * behind fine-detail video QA where the model clips but never re-reads). The
 * PDF/text/image handling and the vision-bridge fallback are model-agnostic and
 * always stated. Recomputed live in {@link ReadFileTool.schema} so it tracks a
 * mid-session `/model` switch, not just the modalities at construction time.
 */
export function buildReadFileDescription(modalities: InputModalities): string {
  const preamble = `Reads and returns the content of a specified file. The file_path argument MUST be an absolute path. Resolve relative user paths against the applicable project root first. If the file is large, the content will be truncated. For text files, the tool's response will clearly indicate if truncation has occurred and will provide details on how to read more of the file using the 'offset' and 'limit' parameters. `;
  const trailer = ` For text files, it can read specific line ranges. For PDF files, use the 'pages' parameter to extract specific page ranges as text (e.g. '1-5'). Large PDFs cannot be read all at once when the model does not support native PDF input; retry with narrower page ranges if the tool reports a PDF is too large. With a configured vision bridge, failed PDF text extraction or an irreducibly large single page may be transcribed automatically, at most four pages per call; this transcription is lossy and marked as untrusted. Jupyter notebooks return structured cell content with outputs.`;

  const nouns: string[] = [];
  const formats: string[] = [];
  if (modalities.audio) {
    nouns.push('audio');
    formats.push('audio (MP3, M4A, WAV, FLAC, OGG, AAC)');
  }
  if (modalities.video) {
    nouns.push('video');
    formats.push('video (MP4, MOV, MKV, WEBM, AVI)');
  }

  if (nouns.length === 0) {
    // Text-only (or image/PDF-only) model: never advertise audio/video.
    return `${preamble}Handles text, images (PNG, JPG, GIF, WEBP, SVG, BMP), PDF files, and Jupyter notebooks (.ipynb).${trailer}`;
  }

  const perceive =
    modalities.video && modalities.audio
      ? 'watch a video (frames + audio) or listen to an audio file'
      : modalities.video
        ? 'watch a video (frames + audio)'
        : 'listen to an audio file';
  const viewHear = modalities.video ? 'view/hear' : 'hear';

  return `${preamble}Handles text, images (PNG, JPG, GIF, WEBP, SVG, BMP), ${nouns.join(', ')}, PDF files, and Jupyter notebooks (.ipynb); ${formats.join(' and ')} require the selected model to support the corresponding modality. When multimodal support is enabled, ${nouns.join(' and ')} files are delivered to you for DIRECT perception — you can actually ${perceive} by reading it. In particular, after you cut or downscale a media segment with a clip/extract tool, call read_file on the resulting clip to actually ${viewHear} that segment yourself before answering — do not assume its contents.${trailer}`;
}

/**
 * Implementation of the ReadFile tool logic
 */
export class ReadFileTool extends BaseDeclarativeTool<
  ReadFileToolParams,
  ToolResult
> {
  static readonly Name: string = ToolNames.READ_FILE;
  override readonly codeModeResultSignature =
    'startLine?: number; endLine?: number; totalLines?: number; totalLinesExact?: boolean; nextOffset?: number; firstPage?: number; lastPage?: number; totalPages?: number; nextPage?: number; morePages?: "known" | "possible"; cells?: Array<{id: string; type: string}>; resourceId?: string; truncated?: boolean';

  // Self-managed: ReadFile controls its own size via line-based paging
  // (offset/limit, default truncateToolOutputLines setting), so it is exempt from the scheduler's
  // char-based truncation. Oversized reads are bounded by the per-message
  // batch budget instead.
  override get maxOutputChars(): number {
    return Number.POSITIVE_INFINITY;
  }

  constructor(
    private config: Config,
    private readonly mediaLimits?: ReadFileMediaLimits,
  ) {
    super(
      ReadFileTool.Name,
      ToolDisplayNames.READ_FILE,
      buildReadFileDescription(config.getEffectiveInputModalities?.() ?? {}),
      Kind.Read,
      {
        properties: {
          file_path: {
            description:
              "The absolute path to the file to read (e.g., '/home/user/project/file.txt'). Relative paths are not supported. You must provide an absolute path.",
            type: 'string',
          },
          offset: {
            description:
              "Optional: For text files, the 0-based line number to start reading from. Requires 'limit' to be set. Use for paginating through large files. Omit or set to null for Jupyter notebooks (.ipynb); null is treated as omitted.",
            type: ['integer', 'null'],
          },
          limit: {
            description:
              "Optional: For text files, maximum number of lines to read. Use with 'offset' to paginate through large files. If omitted, reads the entire file (if feasible, up to a default limit). Omit or set to null for Jupyter notebooks (.ipynb); null is treated as omitted.",
            type: ['integer', 'null'],
          },
          pages: {
            description: `Optional: For PDF files, the page range to extract as text (e.g., '1-5', '3', '10-20'). Pages are 1-indexed. Max ${PDF_MAX_PAGES_PER_READ} pages per request. Open-ended ranges like '3-' are not supported. Use this for large PDFs or when the model does not support native PDF input. Omit or set to null for Jupyter notebooks (.ipynb); null is treated as omitted.`,
            type: ['string', 'null'],
          },
        },
        required: ['file_path'],
        type: 'object',
      },
    );
  }

  // Recompute the model-facing description from the model's CURRENT input
  // modalities each time the declaration is assembled, so a mid-session
  // `/model` switch (e.g. to a text-only model) is reflected — the constructor
  // value only captures the modalities at build time. See
  // {@link buildReadFileDescription}.
  override get schema(): FunctionDeclaration {
    return {
      name: this.name,
      description: buildReadFileDescription(
        this.config.getEffectiveInputModalities?.() ?? {},
      ),
      parametersJsonSchema: this.parameterSchema,
    };
  }

  protected override validateToolParamValues(
    params: ReadFileToolParams,
  ): string | null {
    // Normalize shell-escaped paths (e.g. "my\ file.txt" → "my file.txt")
    // that may reach the LLM via at-completion or manual typing.
    const filePath = unescapePath(params.file_path.trim());
    params.file_path = filePath;

    if (!filePath) {
      return "The 'file_path' parameter must be non-empty.";
    }

    if (!path.isAbsolute(filePath)) {
      return `File path must be absolute, but was relative: ${filePath}. You must provide an absolute path.`;
    }

    params.offset ??= undefined;
    params.limit ??= undefined;
    params.pages ??= undefined;

    if (params.pages !== undefined) {
      const pages = params.pages.trim();
      params.pages = pages.length > 0 ? pages : undefined;
    }

    if (
      path.extname(filePath).toLowerCase() === '.ipynb' &&
      (params.offset !== undefined ||
        params.limit !== undefined ||
        params.pages !== undefined)
    ) {
      return `For Jupyter notebooks (.ipynb), omit 'offset', 'limit', and 'pages' or set them to null. Retry with: ${JSON.stringify({ file_path: filePath, offset: null, limit: null, pages: null })}`;
    }

    if (
      params.offset !== undefined &&
      (!Number.isInteger(params.offset) || params.offset < 0)
    ) {
      return 'Offset must be a non-negative integer';
    }
    if (
      params.limit !== undefined &&
      (!Number.isInteger(params.limit) || params.limit <= 0)
    ) {
      return 'Limit must be a positive integer';
    }

    if (params.pages) {
      const parsed = parsePDFPageRange(params.pages);
      if (!parsed) {
        return `Invalid pages parameter: '${params.pages}'. Use formats like '5' or '1-10'.`;
      }
      if (parsed.lastPage === Infinity) {
        return `Open-ended page ranges (e.g. '3-') are not supported; specify an explicit end page within the ${PDF_MAX_PAGES_PER_READ}-page limit (e.g. '3-22').`;
      }
      const maxPages = PDF_MAX_PAGES_PER_READ;
      if (parsed.lastPage - parsed.firstPage + 1 > maxPages) {
        return `Pages range exceeds maximum of ${maxPages} pages per request.`;
      }
    }

    if (this.config.getFileSystemService().textFileIo) return null;

    const fileService = this.config.getFileService();
    if (fileService.shouldQwenIgnoreFile(params.file_path)) {
      return `File path '${filePath}' is ignored by ${fileService.getQwenIgnoreFileDisplayForPath(params.file_path)} pattern(s).`;
    }

    return null;
  }

  protected createInvocation(
    params: ReadFileToolParams,
  ): ToolInvocation<ReadFileToolParams, ToolResult> {
    return new ReadFileToolInvocation(this.config, params, this.mediaLimits);
  }
}
