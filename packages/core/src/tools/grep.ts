/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { isUtf8 } from 'node:buffer';
import { constants } from 'node:fs';
import fsPromises, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Glob, Ignore, globStream } from 'glob';
import { minimatch } from 'minimatch';
import type { ToolInvocation, ToolResult } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  resolveAndValidatePath,
  formatDisplayPath,
  resolvePath,
  unescapePath,
} from '../utils/paths.js';

import { getSearchDefaultPermission } from './file-read-permission.js';
import { getErrorMessage, isNodeError } from '../utils/errors.js';
import { isGitRepository, NO_EXEC_CONFIG } from '../utils/gitUtils.js';
import { isSameFileIdentity } from '../utils/no-follow-open.js';
import type { Config } from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import type { FileExclusions } from '../utils/ignorePatterns.js';
import { ToolErrorType } from './tool-error.js';
import { decodeAnsiCBytes, isCommandAvailable } from '../utils/shell-utils.js';
import { recordGrepResultFileReads } from './grepReadTracking.js';
import {
  type CodeModeMatch,
  getCurrentToolCallSource,
} from '../code-mode/tool-call-runtime.js';

const debugLogger = createDebugLogger('GREP');
const RAW_PATH_LABEL = 'File (non-UTF-8, hex):';

// --- Interfaces ---

/**
 * Parameters for the GrepTool
 */
export interface GrepToolParams {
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

/**
 * Result object for a single grep match
 */
interface GrepMatch {
  filePath: string | Buffer;
  absoluteFilePath?: string;
  lineNumber: number;
  line: string;
}

interface GrepSearchResult {
  matches: GrepMatch[];
  incomplete: boolean;
}

// A NUL cannot occur in a filename, so byte identities cannot collide with strings.
function matchKey(file: string | Buffer): string {
  return typeof file === 'string' ? file : '\0' + file.toString('hex');
}

function splitGitPaths(output: Buffer): Array<string | Buffer> {
  if (isUtf8(output)) {
    return output.toString('utf8').split('\0').filter(Boolean);
  }

  const entries: Array<string | Buffer> = [];
  const seen = new Set<string>();
  let start = 0;
  for (
    let end = output.indexOf(0);
    end !== -1;
    end = output.indexOf(0, start)
  ) {
    const entry = output.subarray(start, end);
    start = end + 1;
    if (!entry.length) continue;
    if (isUtf8(entry)) {
      entries.push(entry.toString('utf8'));
    } else {
      const key = entry.toString('hex');
      if (!seen.has(key)) entries.push(entry);
      seen.add(key);
    }
  }
  return entries;
}

function rawAbsolutePath(cwd: string, file: Buffer): Buffer {
  return Buffer.concat([Buffer.from(cwd + path.sep), file]);
}

async function lstatRawGitFile(absolute: Buffer, entry: Buffer) {
  for (let i = entry.indexOf('/'); i !== -1; i = entry.indexOf('/', i + 1)) {
    const parent = absolute.subarray(0, absolute.length - entry.length + i);
    if (!(await fsPromises.lstat(parent)).isDirectory()) return undefined;
  }
  return fsPromises.lstat(absolute, { bigint: true });
}

async function isRegularGitFile(
  cwd: string,
  entry: string | Buffer,
): Promise<boolean> {
  const stat =
    typeof entry === 'string'
      ? await fsPromises.lstat(path.resolve(cwd, entry))
      : await lstatRawGitFile(rawAbsolutePath(cwd, entry), entry);
  return stat?.isFile() ?? false;
}

// A directory can change while ordinary grep batches run. On Linux, anchor
// each lookup to the open parent so O_NOFOLLOW protects every component.
async function openRawFile(cwd: string, file: Buffer, signal: AbortSignal) {
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  // A trailing slash or /. would make the kernel follow a final symlink.
  const root = cwd.replace(/(?:\/\.?)+$/, '') || '/';
  if (process.platform !== 'linux') {
    if (!(await fsPromises.lstat(root)).isDirectory()) {
      throw new Error('Unsafe Git search root');
    }
    const absolute = rawAbsolutePath(root, file);
    const before = await lstatRawGitFile(absolute, file);
    if (!before?.isFile()) throw new Error('Unsafe Git path');
    signal.throwIfAborted();

    const handle = await fsPromises.open(absolute, flags);
    try {
      if (!isSameFileIdentity(before, await handle.stat({ bigint: true }))) {
        throw new Error('Cannot verify Git file descriptor');
      }
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  const dirFlags =
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let directory = await fsPromises.open(root, dirFlags);
  try {
    const anchor = await fsPromises
      .stat(`/proc/self/fd/${directory.fd}`, { bigint: true })
      .catch(() => undefined);
    if (
      !anchor ||
      !isSameFileIdentity(anchor, await directory.stat({ bigint: true }))
    ) {
      throw new Error('Cannot verify Git search directory descriptor');
    }
    let start = 0;
    for (
      let end = file.indexOf('/');
      end !== -1;
      end = file.indexOf('/', start)
    ) {
      signal.throwIfAborted();
      const name = file.subarray(start, end);
      if (!name.length || name.equals(Buffer.from('..'))) {
        throw new Error('Invalid Git path');
      }
      const parent = directory;
      directory = await fsPromises.open(
        rawAbsolutePath(`/proc/self/fd/${parent.fd}`, name),
        dirFlags,
      );
      await parent.close();
      start = end + 1;
    }
    return await fsPromises.open(
      rawAbsolutePath(`/proc/self/fd/${directory.fd}`, file.subarray(start)),
      flags,
    );
  } finally {
    await directory.close();
  }
}

// POSIX byte paths cannot be passed through Node's string argv or glob walk.
async function withRawFile<T>(
  cwd: string,
  file: Buffer,
  signal: AbortSignal,
  read: (handle: FileHandle) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const handle = await openRawFile(cwd, file, signal);
  try {
    if (!(await handle.stat()).isFile()) throw new Error('Not a regular file');
    signal.throwIfAborted();
    return await read(handle);
  } finally {
    await handle.close();
  }
}

// GNU grep matches --include against the operand and each slash-delimited
// suffix. Use NUL (impossible in a filename) as a literal separator so
// minimatch treats each suffix as a single segment and wildcards can cross '/'.
function matchesGrepInclude(file: Buffer, glob: string): boolean {
  const name = decodeAnsiCBytes(Array.from(file));
  const pattern = glob.replaceAll('/', '\0');
  const parts = name.split('/');
  return parts.some((_, i) =>
    minimatch(parts.slice(i).join('\0'), pattern, {
      dot: true,
      nonegate: true,
      nocomment: true,
      nobrace: true,
      noext: true,
      noglobstar: true,
    }),
  );
}

/**
 * Ignore-aware tracked + untracked candidates for the fallback strategies.
 * A plain recursive walk also scans ignored build output (dist/). If the
 * listing is unavailable, null preserves the legacy unscoped fallback.
 */
async function gitAwareFileList(
  cwd: string,
  signal: AbortSignal,
): Promise<Array<string | Buffer> | null> {
  // An abort must not be mistaken for "no git here": null sends the search to
  // the recursive branch below, which has no abort handling at all.
  signal.throwIfAborted();
  if (!isGitRepository(cwd) || !isCommandAvailable('git').available) {
    return null;
  }
  try {
    const output = await new Promise<Buffer>((resolve, reject) => {
      const child = spawn(
        'git',
        [
          ...NO_EXEC_CONFIG,
          'ls-files',
          '-z',
          '--cached',
          '--others',
          '--exclude-standard',
        ],
        { cwd, windowsHide: true },
      );
      const onAbort = () => child.kill('SIGKILL');
      signal.addEventListener('abort', onAbort, { once: true });
      const chunks: Buffer[] = [];
      child.stdout.on('data', (c) => chunks.push(c));
      // drained and discarded: the failure below is swallowed by the catch, and
      // an unread pipe would block the child the same way grep's does
      child.stderr.on('data', () => {});
      child.on('error', reject);
      child.on('close', (code) => {
        signal.removeEventListener('abort', onAbort);
        if (code === 0) resolve(Buffer.concat(chunks));
        else reject(new Error(`git ls-files exited with code ${code}`));
      });
    });
    const entries = splitGitPaths(output);
    // git also lists symlinks, submodule gitlinks and index entries whose file
    // is gone. grep dereferences a symlink passed as an explicit operand, which
    // would read targets outside the search root — something neither `git grep`
    // nor a recursive walk does — so keep only operands grep can search.
    // Chunked: one lstat promise per entry over a large corpus costs more memory
    // and time than the same work in bounded batches.
    const LSTAT_BATCH = 1024;
    const searchable: Array<string | Buffer> = [];
    for (let i = 0; i < entries.length; i += LSTAT_BATCH) {
      const stats = await Promise.all(
        entries.slice(i, i + LSTAT_BATCH).map(async (entry) => {
          try {
            return (await isRegularGitFile(cwd, entry)) ? entry : null;
          } catch {
            return null;
          }
        }),
      );
      for (const entry of stats) {
        if (entry !== null) searchable.push(entry);
      }
    }
    return searchable;
  } catch (error) {
    if (signal.aborted) throw error;
    return null;
  }
}

/**
 * System grep over an explicit file list, batched to stay under ARG_MAX.
 * --include still applies to explicit operands, so the glob filter holds.
 */
async function grepOverFileList(
  files: Array<string | Buffer>,
  cwd: string,
  pattern: string,
  glob: string | undefined,
  signal: AbortSignal,
  parse: (output: string, basePath: string, rawPath?: Buffer) => GrepMatch[],
): Promise<GrepSearchResult> {
  const ARGV_BUDGET_BYTES = 128 * 1024;
  const STDERR_SUMMARY_BYTES = 4096;
  const matches: GrepMatch[] = [];
  let incomplete = false;
  let batch: string[] = [];
  let bytes = 0;
  const flush = async (rawPath?: Buffer, fd?: number) => {
    if (!rawPath && batch.length === 0) return;
    // A listener added after the abort already fired never runs, so without
    // this every batch past a cancellation would spawn unkillable.
    signal.throwIfAborted();
    const args = ['-n', '-H', '-E', '--null', '--ignore-case'];
    if (glob && !rawPath) args.push(`--include=${glob}`);
    args.push('-e', pattern, '--', ...batch);
    batch = [];
    bytes = 0;
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn('grep', args, {
        cwd,
        windowsHide: true,
        stdio: [fd ?? 'pipe', 'pipe', 'pipe'],
      });
      const onAbort = () => child.kill('SIGKILL');
      signal.addEventListener('abort', onAbort, { once: true });
      const chunks: Buffer[] = [];
      // Drained in full: grep writes one diagnostic per operand it cannot open,
      // and an unread pipe fills and blocks the child forever. Only what the
      // recursive branch would not tolerate is retained, bounded.
      const unexpected: Buffer[] = [];
      let unexpectedBytes = 0;
      child.stdout?.on('data', (c: Buffer) => chunks.push(c));
      child.stderr?.on('data', (c: Buffer) => {
        const text = c.toString('utf8');
        if (text.includes('Permission denied')) {
          incomplete = true;
          return;
        }
        if (/grep:.*: Is a directory/i.test(text)) return;
        const room = STDERR_SUMMARY_BYTES - unexpectedBytes;
        if (room <= 0) return;
        const kept = c.length > room ? c.subarray(0, room) : c;
        unexpected.push(kept);
        unexpectedBytes += kept.length;
      });
      child.on('error', reject);
      child.on('close', (code) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) {
          reject(new Error('system grep was aborted'));
          return;
        }
        // GNU grep can warn about an unsupported pattern and still exit 0/1.
        // Only trust output without unexpected diagnostics, regardless of code.
        if (unexpectedBytes === 0) {
          resolve(Buffer.concat(chunks).toString('utf8'));
        } else {
          const summary = Buffer.concat(unexpected).toString('utf8').trim();
          reject(
            new Error(
              `system grep exited with code ${code}${
                summary ? `: ${summary}` : ''
              }`,
            ),
          );
        }
      });
    });
    // loop instead of spread: a single batch can exceed the argument limit
    for (const match of parse(output, cwd, rawPath)) matches.push(match);
  };
  const rawFiles: Buffer[] = [];
  for (const file of files) {
    if (Buffer.isBuffer(file)) {
      rawFiles.push(file);
      continue;
    }
    const operand = file === '-' ? './-' : file;
    const size = Buffer.byteLength(operand) + 1;
    if (bytes + size > ARGV_BUDGET_BYTES && batch.length > 0) await flush();
    batch.push(operand);
    bytes += size;
  }
  await flush();
  for (const file of rawFiles) {
    if (glob && !matchesGrepInclude(file, glob)) continue;
    let opened = false;
    try {
      await withRawFile(cwd, file, signal, (handle) => {
        opened = true;
        return flush(file, handle.fd);
      });
    } catch (error) {
      // Engine errors (such as an unsupported pattern) still trigger JS
      // recovery. One unavailable file must not discard a successful batch.
      if (signal.aborted || opened) throw error;
      incomplete = true;
    }
  }
  return { matches, incomplete };
}

class GrepToolInvocation extends BaseToolInvocation<
  GrepToolParams,
  ToolResult
> {
  private readonly fileExclusions: FileExclusions;

  constructor(
    private readonly config: Config,
    params: GrepToolParams,
  ) {
    super(params);
    this.fileExclusions = config.getFileExclusions();
  }

  /**
   * Returns 'ask' for paths outside the workspace, so that external grep
   * searches require user confirmation.
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    if (!this.params.path) {
      return 'allow'; // Default workspace directory
    }
    return getSearchDefaultPermission(
      this.config,
      resolvePath(this.config.getTargetDir(), this.params.path),
    );
  }

  async execute(signal: AbortSignal): Promise<ToolResult> {
    try {
      // Determine which directories to search
      const searchDirs: string[] = [];
      let searchLocationDescription: string;

      if (this.params.path) {
        // User specified a path — search only that directory
        const searchDirAbs = resolveAndValidatePath(
          this.config,
          this.params.path,
          { allowExternalPaths: true },
        );
        searchDirs.push(searchDirAbs);
        searchLocationDescription = `in path "${this.params.path}"`;
      } else {
        // No path specified — search all workspace directories
        const workspaceDirs = this.config
          .getWorkspaceContext()
          .getDirectories();
        searchDirs.push(...workspaceDirs);
        searchLocationDescription =
          workspaceDirs.length > 1
            ? `across ${workspaceDirs.length} workspace directories`
            : `in the workspace directory`;
      }

      const permissionManager = this.config.getPermissionManager?.();
      const filterReadDenied = permissionManager?.hasReadDenyRules?.() ?? false;
      const deniedPathCache = filterReadDenied
        ? new Map<string, boolean>()
        : undefined;
      const isDeniedPath = (fullPath: string): boolean => {
        let denied = deniedPathCache!.get(fullPath);
        if (denied === undefined) {
          denied = permissionManager?.isFileReadDenied?.(fullPath) ?? false;
          deniedPathCache!.set(fullPath, denied);
        }
        return denied;
      };

      // Perform grep search across all directories
      let rawMatches: GrepMatch[] = [];
      let searchIncomplete = false;
      for (const searchDir of searchDirs) {
        const { matches, incomplete } = await this.performGrepSearch({
          pattern: this.params.pattern,
          path: searchDir,
          glob: this.params.glob,
          signal,
        });
        searchIncomplete ||= incomplete;
        const filteredMatches = filterReadDenied
          ? matches.filter((match) => {
              const fullPath =
                match.absoluteFilePath ??
                (Buffer.isBuffer(match.filePath)
                  ? rawAbsolutePath(searchDir, match.filePath).toString('utf8')
                  : path.resolve(searchDir, match.filePath));
              return !isDeniedPath(fullPath);
            })
          : matches;
        // When searching multiple directories, convert relative file paths
        // to absolute paths so results from different directories are
        // unambiguous.
        if (searchDirs.length > 1) {
          for (const match of filteredMatches) {
            if (Buffer.isBuffer(match.filePath)) {
              match.filePath = rawAbsolutePath(searchDir, match.filePath);
            } else if (!path.isAbsolute(match.filePath)) {
              match.filePath = path.resolve(searchDir, match.filePath);
            }
          }
        }
        rawMatches.push(...filteredMatches);
      }

      // Deduplicate matches that might appear from overlapping workspace
      // directories (e.g. parent + child both in workspace dirs).
      if (searchDirs.length > 1) {
        const seen = new Set<string>();
        rawMatches = rawMatches.filter((match) => {
          const key = `${matchKey(match.filePath)}:${match.lineNumber}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      }

      const filterDescription = this.params.glob
        ? ` (filter: "${this.params.glob}")`
        : '';

      // Check if we have any matches
      const codeMode = getCurrentToolCallSource()?.kind === 'code_mode';
      const incompleteSearch = searchIncomplete;
      if (rawMatches.length === 0) {
        const noMatchMsg = searchIncomplete
          ? `Search did not complete for pattern "${this.params.pattern}" ${searchLocationDescription}${filterDescription}. Some files could not be searched.`
          : `No matches found for pattern "${this.params.pattern}" ${searchLocationDescription}${filterDescription}.`;
        return {
          llmContent: noMatchMsg,
          returnDisplay: incompleteSearch
            ? 'Search incomplete'
            : 'No matches found',
          ...(codeMode && {
            codeModeData: { matches: [], truncated: searchIncomplete },
          }),
        };
      }

      const charLimit = this.config.getTruncateToolOutputThreshold();
      const lineLimit = Math.min(
        this.config.getTruncateToolOutputLines(),
        this.params.limit ?? Number.POSITIVE_INFINITY,
      );

      // Apply line limit if specified
      let truncatedByLineLimit = false;
      let matchesToInclude = rawMatches;
      if (rawMatches.length > lineLimit) {
        matchesToInclude = rawMatches.slice(0, lineLimit);
        truncatedByLineLimit = true;
      }

      const totalMatches = rawMatches.length;
      const matchTerm = totalMatches === 1 ? 'match' : 'matches';

      // Build header
      const header = `Found ${totalMatches} ${matchTerm} for pattern "${this.params.pattern}" ${searchLocationDescription}${filterDescription}:\n---\n`;

      // Group matches by file
      const matchesByFile = new Map<string, GrepMatch[]>();
      for (const match of matchesToInclude) {
        const key = matchKey(match.filePath);
        const group = matchesByFile.get(key) ?? [];
        group.push(match);
        matchesByFile.set(key, group);
      }

      // Build grep output
      let grepOutput = '';
      const visiblePaths = new Set<string>();
      const matches: CodeModeMatch[] | undefined = codeMode ? [] : undefined;
      let truncatedByCharLimit = false;
      const appendChunk = (chunk: string): boolean => {
        if (
          Number.isFinite(charLimit) &&
          grepOutput.length + chunk.length > charLimit
        ) {
          grepOutput += chunk.slice(
            0,
            Math.max(charLimit - grepOutput.length, 0),
          );
          grepOutput += '...';
          truncatedByCharLimit = true;
          return false;
        }
        grepOutput += chunk;
        return true;
      };

      for (const [key, group] of matchesByFile) {
        const label = key.startsWith('\0')
          ? RAW_PATH_LABEL + ' ' + key.slice(1)
          : 'File: ' + key;
        if (!appendChunk(label + '\n')) break;
        let stopRendering = false;
        for (const match of group.sort((a, b) => a.lineNumber - b.lineNumber)) {
          const trimmedLine = match.line.trim();
          if (match.absoluteFilePath) visiblePaths.add(match.absoluteFilePath);
          if (!appendChunk(`L${match.lineNumber}: ${trimmedLine}\n`)) {
            stopRendering = true;
            break;
          }
          if (match.absoluteFilePath) {
            matches?.push({
              path: match.absoluteFilePath,
              line: match.lineNumber,
              text: trimmedLine,
            });
          } else {
            searchIncomplete = true;
          }
        }
        if (stopRendering || !appendChunk('---\n')) break;
      }

      // Count how many lines we actually included after character truncation
      const finalLines = grepOutput
        .split('\n')
        .filter(
          (line) =>
            line.trim() &&
            !line.startsWith('File:') &&
            !line.startsWith(RAW_PATH_LABEL) &&
            !line.startsWith('---'),
        );
      const includedLines = finalLines.length;

      // Build result
      let llmContent = header + grepOutput;

      // Add truncation notice if needed
      if (truncatedByLineLimit || truncatedByCharLimit) {
        const omittedMatches = totalMatches - includedLines;
        llmContent += ` [${omittedMatches} ${omittedMatches === 1 ? 'line' : 'lines'} truncated] ...`;
      }

      if (incompleteSearch) {
        if (!llmContent.endsWith('\n---\n')) llmContent += '\n---\n';
        llmContent +=
          '[Search did not complete: Some files could not be searched.]';
      }

      // Use the same summary qualifiers as RipGrepTool.
      let displayMessage = `Found ${totalMatches} ${matchTerm}`;
      const displayTags: string[] = [];
      if (truncatedByLineLimit || truncatedByCharLimit)
        displayTags.push('truncated');
      if (incompleteSearch) displayTags.push('incomplete');
      if (displayTags.length) displayMessage += ` (${displayTags.join(', ')})`;

      const resultFilePaths = Array.from(visiblePaths);
      await recordGrepResultFileReads(this.config, resultFilePaths);

      return {
        llmContent: llmContent.trim(),
        returnDisplay: displayMessage,
        resultFilePaths,
        ...(matches && {
          codeModeData: {
            matches,
            truncated:
              searchIncomplete || truncatedByLineLimit || truncatedByCharLimit,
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
      debugLogger.error(`Error during GrepLogic execution: ${error}`);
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

  /**
   * Parses the standard output of grep-like commands (git grep, system grep).
   * Primary formats are null-delimited:
   * - git grep -z -n: filePath\0lineNumber\0lineContent\n
   * - grep --null -n: filePath\0lineNumber:lineContent\n
   * Also accepts legacy colon-delimited output as a fallback.
   * Handles colons within file paths and line content correctly for null-delimited output.
   * @param {string} output The raw stdout string.
   * @param {string} basePath The absolute directory the search was run from, for relative paths.
   * @returns {GrepMatch[]} Array of match objects.
   */
  private parseGrepOutput(
    output: string,
    basePath: string,
    rawPath?: Buffer,
  ): GrepMatch[] {
    const results: GrepMatch[] = [];
    if (!output) return results;

    const pushMatch = (
      filePathRaw: string,
      lineNumberStr: string,
      lineContent: string,
    ) => {
      const lineNumber = parseInt(lineNumberStr, 10);

      if (!isNaN(lineNumber)) {
        if (rawPath) {
          results.push({
            filePath: rawPath,
            lineNumber,
            line: lineContent.replace(/\r$/, ''),
          });
          return;
        }
        const absoluteFilePath = path.resolve(basePath, filePathRaw);
        const relativeFilePath = path.relative(basePath, absoluteFilePath);

        results.push({
          filePath: relativeFilePath || path.basename(absoluteFilePath),
          absoluteFilePath,
          lineNumber,
          line: lineContent.replace(/\r$/, ''),
        });
      }
    };

    if (output.includes('\0')) {
      let index = 0;
      while (index < output.length) {
        const pathEnd = output.indexOf('\0', index);
        if (pathEnd === -1) break;

        const nextNewline = output.indexOf('\n', index);
        if (nextNewline !== -1 && nextNewline < pathEnd) {
          debugLogger.debug(
            `Skipping unframed grep output line: ${output.substring(
              index,
              nextNewline,
            )}`,
          );
          index = nextNewline + 1;
          continue;
        }

        const filePathRaw = output.substring(index, pathEnd);
        const afterPath = pathEnd + 1;
        const nextNull = output.indexOf('\0', afterPath);
        let lineEnd = output.indexOf('\n', afterPath);
        if (lineEnd === -1) lineEnd = output.length;

        if (nextNull !== -1 && nextNull < lineEnd) {
          // git grep -z -n emits: path\0lineNumber\0lineContent\n
          const lineNumberStr = output.substring(afterPath, nextNull);
          let contentEnd = output.indexOf('\n', nextNull + 1);
          if (contentEnd === -1) contentEnd = output.length;
          const lineContent = output.substring(nextNull + 1, contentEnd);
          pushMatch(filePathRaw, lineNumberStr, lineContent);
          index = contentEnd + 1;
          continue;
        }

        // grep --null -n emits: path\0lineNumber:lineContent\n
        const rest = output.substring(afterPath, lineEnd);
        const separator = rest.indexOf(':');
        if (separator !== -1) {
          pushMatch(
            filePathRaw,
            rest.substring(0, separator),
            rest.substring(separator + 1),
          );
        } else {
          debugLogger.debug(
            `Skipping malformed grep --null record for ${filePathRaw}`,
          );
        }
        index = lineEnd + 1;
      }
      return results;
    }

    // Legacy/non-current callers may still pass colon-delimited grep output.
    const lines = output.split('\n');

    for (const line of lines) {
      if (!line.trim()) continue;

      const normalizedLine = line.replace(/\r$/, '');
      const match = normalizedLine.match(/^(.+?):(\d+):(.*)$/);
      if (!match) continue; // Malformed

      const [, filePathRaw, lineNumberStr, lineContent] = match;
      pushMatch(filePathRaw, lineNumberStr, lineContent);
    }
    return results;
  }

  /**
   * Gets a description of the grep operation
   * @returns A string describing the grep
   */
  getDescription(): string {
    const displayPath = formatDisplayPath(
      this.params.path || '.',
      this.config.getTargetDir(),
    );
    let description = `'${this.params.pattern}' in ${displayPath}`;
    if (this.params.glob) {
      description += ` (filter: '${this.params.glob}')`;
    }

    return description;
  }

  /**
   * Performs the actual search using the prioritized strategies.
   * @param options Search options including pattern, absolute path, and glob filter.
   * @returns The matches and whether the strategy that supplied them skipped unreadable inputs.
   */
  private async performGrepSearch(options: {
    pattern: string;
    path: string; // Expects absolute path
    glob?: string;
    signal: AbortSignal;
  }): Promise<GrepSearchResult> {
    const { pattern, path: absolutePath, glob } = options;
    let strategyUsed = 'none';

    try {
      // --- Strategy 1: git grep ---
      const isGit = isGitRepository(absolutePath);
      const gitAvailable = isGit && isCommandAvailable('git').available;

      if (gitAvailable) {
        strategyUsed = 'git grep';
        // The pattern goes behind `-e` so that one beginning with a dash is
        // read as the pattern instead of as an option. Passed positionally,
        // `git grep -E '-n'` consumes the `-n` as an option and then fails with
        // `fatal: no pattern given` -- and that failure is swallowed by the
        // fallback below, which has the same flaw with a quieter symptom.
        const gitArgs = [
          // `git grep` refreshes the index, which is what runs a
          // repository-planted `core.fsmonitor` helper; only the `--untracked`
          // below keeps this particular argv from doing so.
          ...NO_EXEC_CONFIG,
          'grep',
          '--untracked',
          '-n',
          '-z',
          '-E',
          '--ignore-case',
          '-e',
          pattern,
        ];
        if (glob) {
          gitArgs.push('--', glob);
        }

        try {
          let incomplete = false;
          const output = await new Promise<string>((resolve, reject) => {
            const child = spawn('git', gitArgs, {
              cwd: absolutePath,
              windowsHide: true,
            });
            const stdoutChunks: Buffer[] = [];
            const stderrChunks: Buffer[] = [];

            child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
            child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
            child.on('error', (err) =>
              reject(new Error(`Failed to start git grep: ${err.message}`)),
            );
            child.on('close', (code) => {
              const stdoutData = Buffer.concat(stdoutChunks).toString('utf8');
              const stderrData = Buffer.concat(stderrChunks).toString('utf8');
              incomplete = stderrData.includes('Permission denied');
              if (code === 0) resolve(stdoutData);
              else if (code === 1)
                resolve(''); // No matches
              else
                reject(
                  new Error(`git grep exited with code ${code}: ${stderrData}`),
                );
            });
          });
          return {
            matches: this.parseGrepOutput(output, absolutePath),
            incomplete,
          };
        } catch (gitError: unknown) {
          debugLogger.debug(
            `GrepLogic: git grep failed: ${getErrorMessage(
              gitError,
            )}. Falling back...`,
          );
        }
      }

      // --- Strategy 2: System grep ---
      const { available: grepAvailable } = isCommandAvailable('grep');
      // Extract directory names from exclusion patterns. Both system-grep
      // branches need them: the recursive one as --exclude-dir, the corpus one
      // as a filter, because --exclude-dir is inert against explicit operands.
      const globExcludes = this.fileExclusions.getGlobExcludes();
      const commonExcludes = globExcludes
        .map((pattern) => {
          let dir = pattern;
          if (dir.startsWith('**/')) {
            dir = dir.substring(3);
          }
          if (dir.endsWith('/**')) {
            dir = dir.slice(0, -3);
          } else if (dir.endsWith('/')) {
            dir = dir.slice(0, -1);
          }

          // Only consider patterns that are likely directories. This filters out file patterns.
          if (dir && !dir.includes('/') && !dir.includes('*')) {
            return dir;
          }
          return null;
        })
        .filter((dir): dir is string => !!dir);
      const corpus = grepAvailable
        ? await gitAwareFileList(absolutePath, options.signal)
        : null;
      if (corpus) {
        strategyUsed = 'system grep';
        const excludedDirs = new Set(commonExcludes);
        // Strategy 3 hands the same list to globStream as `ignore:`, so drop the
        // same directories here and keep the two fallbacks on one file set. Only
        // path segments count: the last one is the file name.
        const scopedCorpus = corpus.filter(
          (entry) =>
            !(
              typeof entry === 'string'
                ? entry
                : decodeAnsiCBytes(Array.from(entry))
            )
              .split('/')
              .slice(0, -1)
              .some((segment) => excludedDirs.has(segment)),
        );
        try {
          return await grepOverFileList(
            scopedCorpus,
            absolutePath,
            pattern,
            glob,
            options.signal,
            (output, basePath, rawPath) =>
              this.parseGrepOutput(output, basePath, rawPath),
          );
        } catch (scopedGrepError: unknown) {
          // Recover into the JavaScript strategy, not into the recursive grep
          // below: that one searches the whole tree, which is the scope this
          // corpus exists to keep the fallbacks out of. A cancellation is not a
          // grep failure, so it must not start another search.
          if (options.signal.aborted) throw scopedGrepError;
          debugLogger.debug(
            `GrepLogic: scoped system grep failed: ${getErrorMessage(
              scopedGrepError,
            )}. Falling back...`,
          );
        }
      } else if (grepAvailable) {
        strategyUsed = 'system grep';
        const grepArgs = ['-r', '-n', '-H', '-E', '--null'];
        commonExcludes.forEach((dir) => grepArgs.push(`--exclude-dir=${dir}`));
        if (glob) {
          grepArgs.push(`--include=${glob}`);
        }
        // Same reason as the `-e` above, but this strategy fails silently
        // rather than loudly: with the pattern passed positionally, grep
        // consumes a leading-dash pattern as an option and promotes the `.`
        // search path to be the pattern, which matches every line of every
        // file. The model is handed the whole tree as if it were the result.
        grepArgs.push('-e', pattern);
        grepArgs.push('.');

        try {
          let incomplete = false;
          const output = await new Promise<string>((resolve, reject) => {
            const child = spawn('grep', grepArgs, {
              cwd: absolutePath,
              windowsHide: true,
            });
            const stdoutChunks: Buffer[] = [];
            const stderrChunks: Buffer[] = [];

            const onData = (chunk: Buffer) => stdoutChunks.push(chunk);
            const onStderr = (chunk: Buffer) => {
              const stderrStr = chunk.toString();
              // Suppress common harmless stderr messages
              if (stderrStr.includes('Permission denied')) {
                incomplete = true;
              } else if (!/grep:.*: Is a directory/i.test(stderrStr)) {
                stderrChunks.push(chunk);
              }
            };
            const onError = (err: Error) => {
              cleanup();
              reject(new Error(`Failed to start system grep: ${err.message}`));
            };
            const onClose = (code: number | null) => {
              const stdoutData = Buffer.concat(stdoutChunks).toString('utf8');
              const stderrData = Buffer.concat(stderrChunks)
                .toString('utf8')
                .trim();
              cleanup();
              if (code === 0) resolve(stdoutData);
              else if (code === 1)
                resolve(''); // No matches
              else {
                if (stderrData)
                  reject(
                    new Error(
                      `System grep exited with code ${code}: ${stderrData}`,
                    ),
                  );
                else resolve(''); // Exit code > 1 but no stderr, likely just suppressed errors
              }
            };

            const cleanup = () => {
              child.stdout.removeListener('data', onData);
              child.stderr.removeListener('data', onStderr);
              child.removeListener('error', onError);
              child.removeListener('close', onClose);
              if (child.connected) {
                child.disconnect();
              }
            };

            child.stdout.on('data', onData);
            child.stderr.on('data', onStderr);
            child.on('error', onError);
            child.on('close', onClose);
          });
          return {
            matches: this.parseGrepOutput(output, absolutePath),
            incomplete,
          };
        } catch (grepError: unknown) {
          debugLogger.debug(
            `GrepLogic: System grep failed: ${getErrorMessage(
              grepError,
            )}. Falling back...`,
          );
        }
      }

      // --- Strategy 3: Pure JavaScript Fallback ---
      debugLogger.debug(
        'GrepLogic: Falling back to JavaScript grep implementation.',
      );
      strategyUsed = 'javascript fallback';
      const globPattern = glob ? glob : '**/*';
      const ignorePatterns = globExcludes;
      const jsCorpus =
        corpus ?? (await gitAwareFileList(absolutePath, options.signal));

      // Where the filesystem folds case, git reports the index spelling while
      // the walk below reports the on-disk one, and `--others` lists only the
      // first because git treats them as one file — so a case-only rename git
      // missed would drop every match. Where it does not fold, the two are
      // distinct paths and `--others` lists both, so exact comparison is right.
      const foldsCase =
        process.platform === 'darwin' || process.platform === 'win32';
      const corpusIdentity = (file: string) => {
        const resolved = path.resolve(absolutePath, file);
        return foldsCase ? resolved.toLowerCase() : resolved;
      };
      const allowedFiles = jsCorpus ? new Set<string>() : null;
      const rawFiles: Buffer[] = [];
      if (jsCorpus && allowedFiles) {
        for (const file of jsCorpus) {
          if (typeof file === 'string') allowedFiles.add(corpusIdentity(file));
          else rawFiles.push(file);
        }
      }

      const globOptions = {
        cwd: absolutePath,
        dot: true,
        ignore: ignorePatterns,
        absolute: true,
        nodir: true,
        signal: options.signal,
      };
      const rawGlob = rawFiles.length
        ? new Glob(globPattern, globOptions)
        : null;
      const filesIterator =
        rawGlob?.stream() ?? globStream(globPattern, globOptions);

      const regex = new RegExp(pattern, 'i');
      const allMatches: GrepMatch[] = [];
      let incomplete = false;

      const searchFile = async (file: string | Buffer) => {
        try {
          const content =
            typeof file === 'string'
              ? await fsPromises.readFile(file, 'utf8')
              : await withRawFile(
                  absolutePath,
                  file,
                  options.signal,
                  (handle) =>
                    handle.readFile({
                      encoding: 'utf8',
                      signal: options.signal,
                    }),
                );
          const lines = content.split(/\r?\n/);
          lines.forEach((line, index) => {
            if (regex.test(line)) {
              allMatches.push({
                filePath:
                  typeof file === 'string'
                    ? path.relative(absolutePath, file) || path.basename(file)
                    : file,
                absoluteFilePath: typeof file === 'string' ? file : undefined,
                lineNumber: index + 1,
                line,
              });
            }
          });
        } catch (readError: unknown) {
          options.signal.throwIfAborted();
          // A vanished ordinary file is already outside the current search.
          // A failed raw-byte read leaves coverage of the Git listing incomplete.
          if (
            Buffer.isBuffer(file) ||
            !isNodeError(readError) ||
            readError.code !== 'ENOENT'
          ) {
            incomplete = true;
            debugLogger.debug(
              `GrepLogic: Could not read/process ${matchKey(file)}: ${getErrorMessage(
                readError,
              )}`,
            );
          }
        }
      };

      // glob can emit a real U+FFFD name again for each invalid byte alias.
      const seenPaths = rawFiles.length ? new Set<string>() : undefined;
      for await (const filePath of filesIterator) {
        if (allowedFiles && !allowedFiles.has(corpusIdentity(filePath))) {
          continue;
        }
        if (seenPaths?.has(filePath)) continue;
        seenPaths?.add(filePath);
        await searchFile(filePath);
      }
      if (rawGlob) {
        const cwd = rawGlob.scurry.cwd;
        const filePatterns = rawGlob.patterns
          .map((pattern) => pattern.globString())
          .filter((pattern) => !pattern.endsWith('/'));
        // The walk can step through parents for patterns that still contain
        // ".." after normalization. A matcher on one file cannot certify them.
        const directPatterns = filePatterns.filter(
          (pattern) => !pattern.split('/').includes('..'),
        );
        // Glob has already expanded braces. A remaining brace can be literal.
        const include = new Ignore(
          directPatterns,
          { ...rawGlob, nobrace: true },
          cwd,
        );
        const exclude = new Ignore(ignorePatterns, rawGlob, cwd);
        const hasParentTraversal =
          directPatterns.length !== filePatterns.length;
        for (const file of rawFiles) {
          const entry = cwd.resolve(decodeAnsiCBytes(Array.from(file)));
          if (exclude.ignored(entry)) continue;
          // Ignore also tests with a trailing slash. That match by itself
          // cannot tell whether the walk would reach this regular file.
          const matchesFile =
            include.relative.some((pattern) =>
              pattern.match(entry.relative()),
            ) ||
            include.absolute.some((pattern) => pattern.match(entry.fullpath()));
          if (!matchesFile) {
            incomplete ||= hasParentTraversal || include.ignored(entry);
            continue;
          }
          await searchFile(file);
        }
      }

      return { matches: allMatches, incomplete };
    } catch (error: unknown) {
      debugLogger.error(
        `GrepLogic: Error in performGrepSearch (Strategy: ${strategyUsed}): ${getErrorMessage(
          error,
        )}`,
      );
      throw error; // Re-throw
    }
  }
}

// --- GrepLogic Class ---

/**
 * Implementation of the Grep tool logic (moved from CLI)
 */
export class GrepTool extends BaseDeclarativeTool<GrepToolParams, ToolResult> {
  static readonly Name = ToolNames.GREP;
  override readonly codeModeResultKind = 'matches';

  override get maxOutputChars(): number {
    return 20_000;
  }

  constructor(private readonly config: Config) {
    super(
      GrepTool.Name,
      ToolDisplayNames.GREP,
      'A powerful search tool for finding patterns in files\n\n  Usage:\n  - ALWAYS use Grep for search tasks. NEVER invoke `grep` or `rg` as a Bash command. The Grep tool has been optimized for correct permissions and access.\n  - Supports full regex syntax (e.g., "log.*Error", "function\\s+\\w+")\n  - Filter files with glob parameter (e.g., "*.js", "**/*.tsx")\n  - Case-insensitive by default\n',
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
              'Glob pattern to filter files (e.g. "*.js", "*.{ts,tsx}")',
          },
          path: {
            type: 'string',
            description:
              'File or directory to search in. Defaults to current working directory.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            description:
              'Limit output to first N matching lines. Must be a positive integer. Optional - shows all matches if not specified.',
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
    params: GrepToolParams,
  ): string | null {
    if (
      params.limit !== undefined &&
      (!Number.isInteger(params.limit) || params.limit <= 0)
    ) {
      return 'limit must be a positive integer';
    }

    // Validate pattern is a valid regex
    try {
      new RegExp(params.pattern);
    } catch (error) {
      return `Invalid regular expression pattern: ${params.pattern}. Error: ${getErrorMessage(error)}`;
    }

    // Only validate path if one is provided
    if (params.path) {
      params.path = unescapePath(params.path.trim());
      try {
        resolveAndValidatePath(this.config, params.path, {
          allowExternalPaths: true,
        });
      } catch (error) {
        return getErrorMessage(error);
      }
    }

    return null; // Parameters are valid
  }

  protected createInvocation(
    params: GrepToolParams,
  ): ToolInvocation<GrepToolParams, ToolResult> {
    return new GrepToolInvocation(this.config, params);
  }
}
