/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type { ToolInvocation, ToolResult } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames } from './tool-names.js';
import { ToolErrorType } from './tool-error.js';
import {
  resolveAndValidatePath,
  formatDisplayPath,
  resolvePath,
  unescapePath,
} from '../utils/paths.js';
import { getErrorMessage } from '../utils/errors.js';
import type { Config } from '../config/config.js';
import { runRipgrep, type RipgrepRunResult } from '../utils/ripgrepUtils.js';
import { SchemaValidator } from '../utils/schemaValidator.js';
import type { FileFilteringOptions } from '../utils/file-filtering-options.js';
import { DEFAULT_FILE_FILTERING_OPTIONS } from '../utils/file-filtering-options.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import type { PermissionDecision } from '../permissions/types.js';
import {
  getQwenIgnoreFileNames,
  QwenIgnoreParser,
} from '../utils/qwenIgnoreParser.js';
import {
  formatPermissionOmissionNote,
  recordGrepResultFileReads,
} from './grepReadTracking.js';
import { getCurrentToolCallSource } from '../code-mode/tool-call-runtime.js';
import { logRipgrepRuntimeRecovery } from '../telemetry/loggers.js';
import { RipgrepRuntimeRecoveryEvent } from '../telemetry/types.js';
import { selectPathsDeniedByPermissionRules } from '../core/permission-helpers.js';

const debugLogger = createDebugLogger('RIPGREP');
const RIPGREP_FIELD_SEPARATOR = '';
const RIPGREP_INCOMPLETE_NOTICE =
  'Search did not complete: the results above may not include all matches.';

interface RipgrepJsonEvent {
  type: string;
  data?: {
    path?: { text?: string; bytes?: string };
    lines?: { text?: string };
    line_number?: number;
    binary_offset?: number | null;
  };
}

interface RipgrepMatchLine {
  filePath: string;
  lineNumber: string;
  text: string | undefined;
}

function formatMatchLine(match: RipgrepMatchLine): string {
  return `${match.filePath}:${match.lineNumber}:${match.text ?? ''}`;
}

function getRipgrepJsonPath(
  data: RipgrepJsonEvent['data'],
): string | undefined {
  if (typeof data?.path?.text === 'string') {
    return data.path.text;
  }
  if (typeof data?.path?.bytes === 'string') {
    return Buffer.from(data.path.bytes, 'base64').toString('utf8');
  }
  return undefined;
}

/**
 * Per-process cache for AI ignore-file discovery. The same directories show
 * up across many Grep invocations in a typical session — without caching,
 * each invocation pays 2-3 sync syscalls per searchPath. Bounded so a
 * pathologically long session can't grow without limit.
 *
 * `qwenIgnore`: dir → string[] (cached supported ignore-file paths)
 *
 * **Known staleness window:** an ignore file created mid-session will not be
 * picked up until the entry rotates out of the FIFO (256 entries).
 */
interface QwenIgnoreFileForRipgrep {
  ignoreFileName: string;
  ignoreFilePath: string;
}

const qwenIgnoreCache = new Map<string, readonly QwenIgnoreFileForRipgrep[]>();
const RIPGREP_CACHE_MAX = 256;
function trimCache<K, V>(m: Map<K, V>): void {
  if (m.size <= RIPGREP_CACHE_MAX) return;
  const oldest = m.keys().next().value;
  if (oldest !== undefined) m.delete(oldest as K);
}

function toAbsoluteResultPath(
  filePath: string,
  searchPaths: string[],
  cache?: Map<string, string>,
): string {
  const cachedPath = cache?.get(filePath);
  if (cachedPath !== undefined) {
    return cachedPath;
  }

  let absolutePath: string;
  if (path.isAbsolute(filePath) || path.win32.isAbsolute(filePath)) {
    absolutePath = filePath;
  } else {
    absolutePath = path.resolve(searchPaths[0], filePath);
    for (const searchPath of searchPaths) {
      const candidate = path.resolve(searchPath, filePath);
      if (fs.existsSync(candidate)) {
        absolutePath = candidate;
        break;
      }
    }
  }

  cache?.set(filePath, absolutePath);
  return absolutePath;
}

function isQwenIgnoreFileName(ignoreFileName: string): boolean {
  return ignoreFileName === '.qwenignore';
}

/**
 * Test-only: clear ripGrep's module-level discovery caches between cases.
 */
export function _resetRipGrepCachesForTest(): void {
  qwenIgnoreCache.clear();
}

/**
 * Parameters for the GrepTool (Simplified)
 */
export interface RipGrepToolParams {
  /**
   * The regular expression pattern to search for in file contents
   */
  pattern: string;

  /**
   * The directory to search in (optional, defaults to current directory relative to root)
   */
  path?: string;

  /**
   * Glob pattern to filter files (e.g. "*.js", "*.{ts,tsx}")
   */
  glob?: string;

  /**
   * Maximum number of matching lines to return (optional, shows all if not specified)
   */
  limit?: number;
}

class GrepToolInvocation extends BaseToolInvocation<
  RipGrepToolParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: RipGrepToolParams,
  ) {
    super(params);
  }

  /**
   * Returns 'ask' for paths outside the workspace, so that external grep
   * searches require user confirmation.
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    if (!this.params.path) {
      return 'allow'; // Default workspace directory
    }
    const workspaceContext = this.config.getWorkspaceContext();
    const resolvedPath = resolvePath(
      this.config.getTargetDir(),
      this.params.path,
    );
    if (workspaceContext.isPathWithinWorkspace(resolvedPath)) {
      return 'allow';
    }
    return 'ask';
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    try {
      // Determine which paths to search
      const searchPaths: string[] = [];
      let searchDirDisplay: string;

      if (this.params.path) {
        // User specified a path — search only that path
        const searchDirAbs = resolveAndValidatePath(
          this.config,
          this.params.path,
          { allowFiles: true, allowExternalPaths: true },
        );
        searchPaths.push(searchDirAbs);
        searchDirDisplay = this.params.path;
      } else {
        // No path specified — search all workspace directories
        const workspaceDirs = this.config
          .getWorkspaceContext()
          .getDirectories();
        searchPaths.push(...workspaceDirs);
        searchDirDisplay = '.';
      }

      // Get raw ripgrep output
      const searchResult = await this.performRipgrepSearch({
        pattern: this.params.pattern,
        paths: searchPaths,
        glob: this.params.glob,
        signal,
      });
      const rawOutput = searchResult.stdout;

      // Build search description
      const searchLocationDescription = this.params.path
        ? `in path "${searchDirDisplay}"`
        : searchPaths.length > 1
          ? `across ${searchPaths.length} workspace directories`
          : `in the workspace directory`;

      const filterDescription = this.params.glob
        ? ` (filter: "${this.params.glob}")`
        : '';

      const resolvedPathCache = new Map<string, string>();
      const codeMode = getCurrentToolCallSource()?.kind === 'code_mode';
      let skippedMatch = false;
      let binaryPaths: Set<string> | undefined;
      let allLines = rawOutput
        .split('\n')
        .filter((line) => line.trim())
        .flatMap((line): RipgrepMatchLine[] => {
          if (line.startsWith('{')) {
            const matchEvent = line.startsWith('{"type":"match"');
            if (!matchEvent && !(codeMode && line.startsWith('{"type":"end"')))
              return [];
            try {
              const { type, data } = JSON.parse(line) as RipgrepJsonEvent;
              if (type === 'end') {
                if (typeof data?.binary_offset === 'number') {
                  const binaryPath = getRipgrepJsonPath(data);
                  if (binaryPath !== undefined)
                    (binaryPaths ??= new Set()).add(binaryPath);
                }
                return [];
              }
              const filePath = getRipgrepJsonPath(data);
              if (
                type !== 'match' ||
                filePath === undefined ||
                typeof data?.line_number !== 'number'
              ) {
                skippedMatch ||= matchEvent;
                return [];
              }
              return [
                {
                  filePath,
                  lineNumber: String(data.line_number),
                  text: data.lines?.text?.replace(/\r?\n$/, ''),
                },
              ];
            } catch {
              skippedMatch ||= matchEvent;
              return [];
            }
          }

          const fields = line.split(RIPGREP_FIELD_SEPARATOR);
          if (fields.length === 1) {
            const firstColon = line.indexOf(':');
            const secondColon =
              firstColon === -1 ? -1 : line.indexOf(':', firstColon + 1);
            if (firstColon === -1 || secondColon === -1) return [];
            const filePath = line.substring(0, firstColon);
            const lineNumber = line.substring(firstColon + 1, secondColon);
            if (!/^[0-9]+$/.test(lineNumber)) return [];
            return [
              {
                filePath,
                lineNumber,
                text: line.substring(secondColon + 1),
              },
            ];
          }
          if (fields.length !== 3) return [];
          const [filePath, lineNumber, content] = fields;
          return [{ filePath, lineNumber, text: content }];
        });

      const filteringOptions = this.getFileFilteringOptions();
      if (filteringOptions.respectQwenIgnore) {
        allLines = this.filterQwenIgnoredMatches(
          allLines,
          searchPaths,
          resolvedPathCache,
          filteringOptions.customIgnoreFiles,
        );
      }

      // Deduplicate lines from potentially overlapping workspace directories.
      // ripgrep reports the same file twice when given paths like /a and /a/sub.
      if (searchPaths.length > 1) {
        const seen = new Set<string>();
        allLines = allLines.filter((line) => {
          const key = `${line.filePath}:${line.lineNumber}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      }

      const permissionManager = this.config.getPermissionManager?.();
      const deniedPaths = permissionManager
        ? await selectPathsDeniedByPermissionRules(
            permissionManager,
            ToolNames.GREP,
            this.config.getTargetDir(),
            Array.from(
              new Set(
                allLines.map((line) =>
                  toAbsoluteResultPath(
                    line.filePath,
                    searchPaths,
                    resolvedPathCache,
                  ),
                ),
              ),
            ),
          )
        : new Set<string>();
      const omittedFileCount = deniedPaths.size;
      const omittedFilesNote = formatPermissionOmissionNote(omittedFileCount);
      if (omittedFileCount > 0) {
        debugLogger.debug('Files omitted by permission rules:', [
          ...deniedPaths,
        ]);
        allLines = allLines.filter(
          (line) =>
            !deniedPaths.has(
              toAbsoluteResultPath(
                line.filePath,
                searchPaths,
                resolvedPathCache,
              ),
            ),
        );
      }

      const totalMatches = allLines.length;
      if (totalMatches === 0) {
        if (searchResult.incomplete) {
          const incompleteMsg = this.buildIncompleteSearchMessage(
            searchLocationDescription,
            filterDescription,
            searchResult.error,
          );
          return {
            llmContent:
              incompleteMsg +
              (omittedFilesNote ? `\n---\n${omittedFilesNote}` : ''),
            returnDisplay: `Error: Search incomplete${omittedFilesNote ? ` ${omittedFilesNote}` : ''}`,
            ...(codeMode && { codeModeData: { matches: [], truncated: true } }),
          };
        }
        const noMatchMsg = `${omittedFileCount > 0 ? 'No permitted matches found' : 'No matches found'} for pattern "${this.params.pattern}" ${searchLocationDescription}${filterDescription}.`;
        return {
          llmContent:
            noMatchMsg + (omittedFilesNote ? `\n---\n${omittedFilesNote}` : ''),
          returnDisplay: `${omittedFileCount > 0 ? 'No permitted matches found' : 'No matches found'}${omittedFilesNote ? ` ${omittedFilesNote}` : ''}`,
          ...(codeMode && {
            codeModeData: { matches: [], truncated: skippedMatch },
          }),
        };
      }
      const matchTerm = totalMatches === 1 ? 'match' : 'matches';

      // Build header early to calculate available space
      const header = `Found ${totalMatches} ${matchTerm} for pattern "${this.params.pattern}" ${searchLocationDescription}${filterDescription}:\n---\n`;

      const charLimit = this.config.getTruncateToolOutputThreshold();
      const lineLimit = Math.min(
        this.config.getTruncateToolOutputLines(),
        this.params.limit ?? Number.POSITIVE_INFINITY,
      );

      // Apply line limit first (if specified)
      let truncatedByLineLimit = false;
      let linesToInclude = allLines;
      if (allLines.length > lineLimit) {
        linesToInclude = allLines.slice(0, lineLimit);
        truncatedByLineLimit = true;
      }

      // Build output and track how many lines we include, respecting character limit
      let grepOutput = '';
      let truncatedByCharLimit = false;
      let includedLines = 0;
      const visibleLines: RipgrepMatchLine[] = [];
      if (Number.isFinite(charLimit)) {
        const parts: string[] = [];
        let currentLength = 0;

        for (const line of linesToInclude) {
          const sep = includedLines > 0 ? 1 : 0;
          const rawLine = formatMatchLine(line);
          const projectedLength = currentLength + rawLine.length + sep;
          if (projectedLength <= charLimit) {
            parts.push(rawLine);
            visibleLines.push(line);
            includedLines++;
            currentLength = projectedLength;
          } else {
            const remaining = Math.max(charLimit - currentLength - sep, 10);
            const partialLine = rawLine.slice(0, remaining);
            parts.push(partialLine + '...');
            visibleLines.push(line);
            truncatedByCharLimit = true;
            break;
          }
        }

        grepOutput = parts.join('\n');
      } else {
        grepOutput = linesToInclude.map(formatMatchLine).join('\n');
        visibleLines.push(...linesToInclude);
        includedLines = linesToInclude.length;
      }

      // Build result
      let llmContent = header + grepOutput;

      // Add truncation notice if needed
      if (truncatedByLineLimit || truncatedByCharLimit) {
        const omittedMatches = totalMatches - includedLines;
        llmContent += `\n---\n[${omittedMatches} ${omittedMatches === 1 ? 'line' : 'lines'} truncated] ...`;
      }

      if (searchResult.incomplete) {
        llmContent += `\n---\n[${RIPGREP_INCOMPLETE_NOTICE}]`;
      }
      if (omittedFilesNote) {
        llmContent += `\n---\n${omittedFilesNote}`;
      }

      // Build display message (show real count, not truncated)
      let displayMessage = `Found ${totalMatches} ${matchTerm}`;
      const displayTags: string[] = [];
      if (truncatedByLineLimit || truncatedByCharLimit) {
        displayTags.push('truncated');
      }
      if (searchResult.incomplete) {
        displayTags.push('incomplete');
      }
      if (displayTags.length > 0) {
        displayMessage += ` (${displayTags.join(', ')})`;
      }
      if (omittedFilesNote) {
        displayMessage += ` ${omittedFilesNote}`;
      }

      const resultFilePaths = Array.from(
        new Set(
          visibleLines.map((line) =>
            toAbsoluteResultPath(line.filePath, searchPaths, resolvedPathCache),
          ),
        ),
      );
      await recordGrepResultFileReads(this.config, resultFilePaths);

      const matches = codeMode
        ? visibleLines.slice(0, includedLines).flatMap((match) => {
            const line = Number(match.lineNumber);
            if (
              match.text === undefined ||
              binaryPaths?.has(match.filePath) ||
              !/^\d+$/.test(match.lineNumber) ||
              !Number.isSafeInteger(line) ||
              line < 1
            )
              return [];
            return [
              {
                path: toAbsoluteResultPath(
                  match.filePath,
                  searchPaths,
                  resolvedPathCache,
                ),
                line,
                text: match.text,
              },
            ];
          })
        : undefined;

      return {
        llmContent: llmContent.trim(),
        returnDisplay: displayMessage,
        resultFilePaths,
        ...(matches && {
          codeModeData: {
            matches,
            truncated:
              skippedMatch ||
              matches.length < totalMatches ||
              searchResult.incomplete,
          },
        }),
        // This render is already bounded, so the scheduler must not measure
        // its own body and report it as the raw size. The pre-reduction size
        // existed only inside the append loop that skipped it, and rebuilding
        // the full render to count it is the allocation the limit avoids;
        // declare it unknown instead (#13652 R2-5).
        ...(truncatedByLineLimit || truncatedByCharLimit
          ? { rawOutputSize: null, truncatedByProducer: true }
          : {}),
      };
    } catch (error) {
      debugLogger.error('Error during ripgrep search operation:', error);
      const errorMessage = getErrorMessage(error);
      return {
        llmContent: `Error during grep search operation: ${errorMessage}`,
        returnDisplay: `Error: ${errorMessage}`,
        error: {
          message: errorMessage,
          type: ToolErrorType.GREP_EXECUTION_ERROR,
        },
      };
    }
  }

  private filterQwenIgnoredMatches(
    lines: RipgrepMatchLine[],
    searchPaths: string[],
    resolvedPathCache: Map<string, string>,
    customIgnoreFiles?: string[],
  ): RipgrepMatchLine[] {
    const parsers = new Map<string, QwenIgnoreParser>();

    return lines.filter((line) => {
      const absolutePath = toAbsoluteResultPath(
        line.filePath,
        searchPaths,
        resolvedPathCache,
      );
      const ignoreRoot = this.getIgnoreRootForSearchPath(absolutePath);
      if (ignoreRoot === undefined) {
        return true;
      }
      let parser = parsers.get(ignoreRoot);
      if (parser === undefined) {
        parser = new QwenIgnoreParser(ignoreRoot, customIgnoreFiles);
        parsers.set(ignoreRoot, parser);
      }

      return !parser.isIgnored(absolutePath);
    });
  }

  private async performRipgrepSearch(options: {
    pattern: string;
    paths: string[]; // Can be files or directories
    glob?: string;
    signal: AbortSignal;
  }): Promise<RipgrepRunResult> {
    const { pattern, paths, glob } = options;

    const rgArgs: string[] = [
      '--json',
      '--no-messages',
      '--path-separator',
      '/',
      '--ignore-case',
      '--regexp',
      pattern,
    ];

    // Add file exclusions from .gitignore and AI-specific ignore files
    const filteringOptions = this.getFileFilteringOptions();
    if (!filteringOptions.respectGitIgnore) {
      rgArgs.push('--no-ignore-vcs');
    }

    if (filteringOptions.respectQwenIgnore) {
      // Load ignore files from each workspace directory, not just the primary one.
      const seenIgnoreFiles = new Set<string>();
      // Pass .qwenignore last so custom ignore negations cannot override it.
      const nonQwenIgnorePaths: string[] = [];
      const qwenIgnorePathsForRipgrep: string[] = [];
      const ignoreFileNames = getQwenIgnoreFileNames(
        filteringOptions.customIgnoreFiles,
      );
      for (const searchPath of paths) {
        const ignoreRoot = this.getIgnoreRootForSearchPath(searchPath);
        if (ignoreRoot === undefined) {
          continue;
        }
        const cacheKey = [ignoreRoot, ...ignoreFileNames].join('\0');
        let qwenIgnoreFiles = qwenIgnoreCache.get(cacheKey);
        if (qwenIgnoreFiles === undefined) {
          qwenIgnoreFiles = ignoreFileNames
            .map((ignoreFileName) => ({
              ignoreFileName,
              ignoreFilePath: path.join(ignoreRoot, ignoreFileName),
            }))
            .filter(({ ignoreFilePath }) => fs.existsSync(ignoreFilePath));
          qwenIgnoreCache.set(cacheKey, qwenIgnoreFiles);
          trimCache(qwenIgnoreCache);
        }
        for (const { ignoreFileName, ignoreFilePath } of qwenIgnoreFiles) {
          if (!seenIgnoreFiles.has(ignoreFilePath)) {
            if (isQwenIgnoreFileName(ignoreFileName)) {
              qwenIgnorePathsForRipgrep.push(ignoreFilePath);
            } else {
              nonQwenIgnorePaths.push(ignoreFilePath);
            }
            seenIgnoreFiles.add(ignoreFilePath);
          }
        }
      }
      for (const qwenIgnorePath of [
        ...nonQwenIgnorePaths,
        ...qwenIgnorePathsForRipgrep,
      ]) {
        rgArgs.push('--ignore-file', qwenIgnorePath);
      }
    }

    // Add glob pattern if provided
    if (glob) {
      rgArgs.push('--glob', glob);
    }

    rgArgs.push('--threads', '4');
    // Pass all search paths to ripgrep (it supports multiple paths natively)
    rgArgs.push(...paths);

    const result = await runRipgrep(
      rgArgs,
      options.signal,
      this.config.getUseBuiltinRipgrep(),
    );
    this.logRipgrepRuntimeRecovery(result);
    if (result.error && !result.stdout.trim()) {
      throw result.error;
    }

    return result;
  }

  private buildIncompleteSearchMessage(
    searchLocationDescription: string,
    filterDescription: string,
    error?: Error,
  ): string {
    // Keep the instruction explicit: an incomplete scan with zero valid matches
    // is unknown coverage, not negative proof that no matches exist.
    const errorDetail = error ? ` Error: ${getErrorMessage(error)}` : '';
    return `Search did not complete for pattern "${this.params.pattern}" ${searchLocationDescription}${filterDescription}. No valid matches were returned; do not treat this as no matches.${errorDetail}`;
  }

  private logRipgrepRuntimeRecovery(result: RipgrepRunResult): void {
    const { recovery } = result;
    if (recovery === undefined) {
      return;
    }
    if (recovery.failureKind === undefined) {
      return;
    }
    if (!recovery.retryTriggered && !result.incomplete && !result.error) {
      return;
    }

    // Only bounded recovery metadata is emitted here; pattern, paths, stdout,
    // stderr, and raw error text stay out of telemetry.
    const eventParams: ConstructorParameters<
      typeof RipgrepRuntimeRecoveryEvent
    >[0] = {
      selection_mode: recovery.selectionMode,
      retry_triggered: recovery.retryTriggered,
      failure_kind: recovery.failureKind,
    };
    if (recovery.retrySucceeded !== undefined) {
      eventParams.retry_succeeded = recovery.retrySucceeded;
    }

    logRipgrepRuntimeRecovery(
      this.config,
      new RipgrepRuntimeRecoveryEvent(eventParams),
    );
  }

  private getIgnoreRootForSearchPath(searchPath: string): string | undefined {
    const resolvedSearchPath = path.resolve(searchPath);
    for (const workspaceDir of this.config
      .getWorkspaceContext()
      .getDirectories()) {
      const resolvedWorkspaceDir = path.resolve(workspaceDir);
      const relative = path.relative(resolvedWorkspaceDir, resolvedSearchPath);
      if (
        relative === '' ||
        (relative !== '..' &&
          !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative))
      ) {
        return resolvedWorkspaceDir;
      }
    }
    return undefined;
  }

  private getFileFilteringOptions(): FileFilteringOptions {
    const options = this.config.getFileFilteringOptions?.();
    return {
      respectGitIgnore:
        options?.respectGitIgnore ??
        DEFAULT_FILE_FILTERING_OPTIONS.respectGitIgnore,
      respectQwenIgnore:
        options?.respectQwenIgnore ??
        DEFAULT_FILE_FILTERING_OPTIONS.respectQwenIgnore,
      customIgnoreFiles:
        options?.customIgnoreFiles ??
        DEFAULT_FILE_FILTERING_OPTIONS.customIgnoreFiles,
    };
  }

  /**
   * Gets a description of the grep operation
   * @returns A string describing the grep
   */
  getDescription(): string {
    let description = `'${this.params.pattern}'`;
    if (this.params.path) {
      const displayPath = formatDisplayPath(
        this.params.path,
        this.config.getTargetDir(),
      );
      description += ` in ${displayPath}`;
    }
    if (this.params.glob) {
      description += ` (filter: '${this.params.glob}')`;
    }

    return description;
  }
}

/**
 * Implementation of the Grep tool logic
 */
export class RipGrepTool extends BaseDeclarativeTool<
  RipGrepToolParams,
  ToolResult
> {
  static readonly Name = ToolNames.GREP;
  override readonly codeModeResultKind = 'matches';

  override get maxOutputChars(): number {
    return 20_000;
  }

  constructor(private readonly config: Config) {
    super(
      RipGrepTool.Name,
      'Grep',
      'A powerful search tool built on ripgrep\n\n  Usage:\n  - ALWAYS use Grep for search tasks. NEVER invoke `grep` or `rg` as a Bash command. The Grep tool has been optimized for correct permissions and access.\n  - Supports full regex syntax (e.g., "log.*Error", "function\\s+\\w+")\n  - Filter files with glob parameter (e.g., "*.js", "**/*.tsx")\n  - Pattern syntax: Uses ripgrep (not grep) - special regex characters need escaping (use `interface\\{\\}` to find `interface{}` in Go code)\n',
      Kind.Search,
      {
        properties: {
          pattern: {
            type: 'string',
            description:
              'The regular expression pattern to search for in file contents',
          },
          glob: {
            type: 'string',
            description:
              'Glob pattern to filter files (e.g. "*.js", "*.{ts,tsx}") - maps to rg --glob',
          },
          path: {
            type: 'string',
            description:
              'File or directory to search in (rg PATH). Defaults to current working directory.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            description:
              'Limit output to first N lines/entries. Must be a positive integer. Optional - shows all matches if not specified.',
          },
        },
        required: ['pattern'],
        type: 'object',
      },
    );
  }

  /**
   * Validates the parameters for the tool
   * @param params Parameters to validate
   * @returns An error message string if invalid, null otherwise
   */
  protected override validateToolParamValues(
    params: RipGrepToolParams,
  ): string | null {
    const errors = SchemaValidator.validate(
      this.schema.parametersJsonSchema,
      params,
    );
    if (errors) {
      return errors;
    }

    if (
      params.limit !== undefined &&
      (!Number.isInteger(params.limit) || params.limit <= 0)
    ) {
      return 'limit must be a positive integer';
    }

    // Only validate path if one is provided
    if (params.path) {
      params.path = unescapePath(params.path.trim());
      try {
        resolveAndValidatePath(this.config, params.path, {
          allowFiles: true,
          allowExternalPaths: true,
        });
      } catch (error) {
        return getErrorMessage(error);
      }
    }

    return null; // Parameters are valid
  }

  protected createInvocation(
    params: RipGrepToolParams,
  ): ToolInvocation<RipGrepToolParams, ToolResult> {
    return new GrepToolInvocation(this.config, params);
  }
}
