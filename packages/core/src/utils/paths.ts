/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import * as crypto from 'node:crypto';
import type { Config } from '../config/config.js';
import { isNodeError } from './errors.js';
import { isKnownLocalWindowsVolume } from './windows-local-volumes.js';

export const QWEN_DIR = '.qwen';
export const GOOGLE_ACCOUNTS_FILENAME = 'google_accounts.json';

/**
 * Cache for `validatePath`'s isDirectory check. Only positive results are
 * cached — ENOENT and other errors fall through every time so a freshly
 * created file is picked up immediately. Same path validated by back-to-back
 * tool calls (very common: model reads several files in one dir) used to
 * cost one syscall each.
 *
 * **Known tradeoff:** if a path is deleted and recreated as a different
 * type (dir→file or file→dir) within the same process, the cache returns
 * the stale type. The downstream tool will then hit a meaningful error
 * (e.g., "not a directory") instead of a clean "does not exist", but no
 * files are corrupted. This is rare enough in model-driven workflows that
 * we accept the staleness for the common-case perf win.
 */
const isDirectoryCache = new Map<string, boolean>();
const VALIDATE_PATH_CACHE_MAX = 1024;

/**
 * Test-only: clear the validatePath stat cache. Module-level state would
 * otherwise leak across vitest cases — `beforeEach(() => _resetValidatePathCacheForTest())`.
 */
export function _resetValidatePathCacheForTest(): void {
  isDirectoryCache.clear();
}

/**
 * Special characters that need to be escaped in file paths for shell compatibility.
 * Includes: spaces, parentheses, brackets, braces, semicolons, ampersands, pipes,
 * asterisks, question marks, dollar signs, backticks, quotes, hash, and other shell metacharacters.
 */
export const SHELL_SPECIAL_CHARS = /[ \t()[\]{};|*?$`'"#&<>!~,]/;

// Single shared list of path-argument keys used across file tools.
// file_path (Edit, ReadFile, WriteFile), path (Glob, Grep, Ls, RipGrep),
// filePath (Lsp), notebook_path.
export const PATH_ARG_KEYS = [
  'file_path',
  'path',
  'filePath',
  'notebook_path',
] as const;

/** Compiled regex for unescapePath — hoisted to avoid re-compilation per call. */
const UNESCAPE_REGEX = (() => {
  const inner = SHELL_SPECIAL_CHARS.source.slice(1, -1);
  return new RegExp(`\\\\([${inner}])`, 'g');
})();

/**
 * Replaces the home directory with a tilde.
 * @param filePath - The path to tildeify.
 * @param homeOverride - Optional home directory override for callers that
 * track home themselves (e.g. memory discovery resolves it at load time so
 * display and discovery agree).
 * @returns The tildeified path.
 */
export function tildeifyPath(filePath: string, homeOverride?: string): string {
  const rawHomeDir = homeOverride ?? os.homedir();
  if (!rawHomeDir) {
    return filePath;
  }

  const homeDir = path.normalize(rawHomeDir);
  const normalizedPath = path.normalize(filePath);
  if (normalizedPath === homeDir) {
    return '~';
  }
  if (normalizedPath.startsWith(`${homeDir}${path.sep}`)) {
    return normalizedPath.replace(homeDir, '~');
  }
  return filePath;
}

/**
 * Expands tilde (~) to the full home directory path.
 * Supports both POSIX-style ~/ and Windows-style ~\ home-relative paths.
 * @param p - The path to expand.
 * @returns The expanded path.
 */
function expandTilde(p: string): string {
  if (!p) {
    return '';
  }
  if (p === '~') {
    return os.homedir();
  }
  if (p === '~/' || p === '~\\') {
    return os.homedir() + path.sep;
  }
  if (p.startsWith('~/')) {
    return path.join(os.homedir(), p.substring(2));
  }
  if (p.startsWith('~\\')) {
    const rest = p.substring(2);
    const hasTrailingSep = rest.endsWith('/') || rest.endsWith('\\');
    const expandedPath = path.join(
      os.homedir(),
      ...rest.split(/[/\\]+/).filter(Boolean),
    );
    return hasTrailingSep ? expandedPath + path.sep : expandedPath;
  }
  return p;
}

/**
 * Expands tilde (~) and Windows-style %userprofile% to the full home directory path.
 * @param p - The path to expand.
 * @returns The expanded path.
 */
export function expandHomeDir(p: string): string {
  if (!p) {
    return '';
  }
  const userProfilePrefix = '%userprofile%';
  const lowerPath = p.toLowerCase();
  if (lowerPath === userProfilePrefix) {
    return path.normalize(os.homedir());
  }
  if (
    lowerPath === `${userProfilePrefix}/` ||
    lowerPath === `${userProfilePrefix}\\`
  ) {
    return path.normalize(os.homedir() + path.sep);
  }
  if (
    lowerPath.startsWith(`${userProfilePrefix}/`) ||
    lowerPath.startsWith(`${userProfilePrefix}\\`)
  ) {
    const rest = p.substring(userProfilePrefix.length + 1);
    const hasTrailingSep = rest.endsWith('/') || rest.endsWith('\\');
    const expandedPath = path.join(
      os.homedir(),
      ...rest.split(/[/\\]+/).filter(Boolean),
    );
    return path.normalize(
      hasTrailingSep ? expandedPath + path.sep : expandedPath,
    );
  }
  if (lowerPath.startsWith(userProfilePrefix)) {
    return path.normalize(os.homedir() + p.substring(userProfilePrefix.length));
  }
  return path.normalize(expandTilde(p));
}

/**
 * Shortens a path string if it exceeds maxLen, prioritizing the start and end segments.
 * Shows root + first segment + "..." + end segments when middle segments are omitted.
 * Example: /path/to/a/very/long/file.txt -> /path/.../long/file.txt
 */
export function shortenPath(filePath: string, maxLen: number = 80): string {
  if (filePath.length <= maxLen) {
    return filePath;
  }

  const separator = path.sep;
  const ellipsis = '...';

  // Simple fallback for very short maxLen
  if (maxLen < 10) {
    return filePath.substring(0, maxLen - 3) + ellipsis;
  }

  const parsedPath = path.parse(filePath);
  const root = parsedPath.root;
  const relativePath = filePath.substring(root.length);
  const segments = relativePath.split(separator).filter((s) => s !== '');

  // Handle edge cases: no segments or single segment
  if (segments.length === 0) {
    return root.length <= maxLen
      ? root
      : root.substring(0, maxLen - 3) + ellipsis;
  }

  if (segments.length === 1) {
    const full = root + segments[0];
    if (full.length <= maxLen) {
      return full;
    }
    const keepLen = Math.floor((maxLen - 3) / 2);
    const start = full.substring(0, keepLen);
    const end = full.substring(full.length - keepLen);
    return `${start}${ellipsis}${end}`;
  }

  // For 2+ segments: build from start and end, insert "..." if there's a gap
  const startPart = root + segments[0]; // Always include root and first segment

  // Collect segments from the end, working backwards
  const endSegments: string[] = [];

  for (let i = segments.length - 1; i >= 1; i--) {
    const segment = segments[i];

    // Calculate what the total would be if we add this segment
    const endPart = [segment, ...endSegments].join(separator);
    const needsEllipsis = i > 1; // If we're not at segment[1], there's a gap

    let candidateResult: string;
    if (needsEllipsis) {
      candidateResult = startPart + separator + ellipsis + separator + endPart;
    } else {
      candidateResult = startPart + separator + endPart;
    }

    if (candidateResult.length <= maxLen) {
      endSegments.unshift(segment);

      // If we've reached segment[1], we have all segments - return immediately
      if (i === 1) {
        return candidateResult;
      }
    } else {
      break; // Can't add more segments
    }
  }

  // Build final result
  if (endSegments.length === 0) {
    // Couldn't fit any end segments - use simple truncation
    const keepLen = Math.floor((maxLen - 3) / 2);
    const start = filePath.substring(0, keepLen);
    const end = filePath.substring(filePath.length - keepLen);
    return `${start}${ellipsis}${end}`;
  }

  // We have some end segments but not all - there's a gap, insert ellipsis
  return (
    startPart + separator + ellipsis + separator + endSegments.join(separator)
  );
}

/**
 * Calculates the relative path from a root directory to a target path.
 * Ensures both paths are resolved before calculating.
 * Returns '.' if the target path is the same as the root directory.
 *
 * @param targetPath The absolute or relative path to make relative.
 * @param rootDirectory The absolute path of the directory to make the target path relative to.
 * @returns The relative path from rootDirectory to targetPath.
 */
export function makeRelative(
  targetPath: string,
  rootDirectory: string,
): string {
  const resolvedTargetPath = path.resolve(targetPath);
  const resolvedRootDirectory = path.resolve(rootDirectory);

  if (!isSubpath(resolvedRootDirectory, resolvedTargetPath)) {
    return resolvedTargetPath;
  }

  const relativePath = path.relative(resolvedRootDirectory, resolvedTargetPath);

  // If the paths are the same, path.relative returns '', return '.' instead
  return relativePath || '.';
}

/**
 * Formats a file path for terminal display.
 *
 * - Project-internal paths render relative to `rootDirectory` (the root
 *   itself renders as '.').
 * - Paths outside the project stay absolute, with the home directory
 *   shortened to '~'.
 * - Anything longer than `maxLen` is compressed by shortenPath(), which
 *   drops middle segments rather than truncating the file name.
 *
 * Relative and '~'-prefixed inputs are resolved against `rootDirectory`
 * first, so callers can pass raw user-supplied tool params verbatim.
 *
 * @param filePath The path to format (absolute, relative, or tilde-prefixed).
 * @param rootDirectory The absolute path of the project root.
 * @param maxLen Maximum display length before middle-segment compression.
 * @returns The formatted path for display.
 */
export function formatDisplayPath(
  filePath: string,
  rootDirectory: string,
  maxLen: number = 80,
): string {
  const resolved = resolvePath(rootDirectory, filePath);
  const relative = makeRelative(resolved, rootDirectory);
  // makeRelative returns the resolved absolute path when the target is
  // outside rootDirectory — only then does the home-dir shorthand apply.
  const display = path.isAbsolute(relative) ? tildeifyPath(relative) : relative;
  return shortenPath(display, maxLen);
}

/**
 * Escapes special characters in a file path like macOS terminal does.
 * Escapes: spaces, parentheses, brackets, braces, semicolons, ampersands, pipes,
 * asterisks, question marks, dollar signs, backticks, quotes, hash, and other shell metacharacters.
 */
export function escapePath(filePath: string): string {
  let result = '';
  for (let i = 0; i < filePath.length; i++) {
    const char = filePath[i];

    // Count consecutive backslashes before this character
    let backslashCount = 0;
    for (let j = i - 1; j >= 0 && filePath[j] === '\\'; j--) {
      backslashCount++;
    }

    // Character is already escaped if there's an odd number of backslashes before it
    const isAlreadyEscaped = backslashCount % 2 === 1;

    // Only escape if not already escaped
    if (!isAlreadyEscaped && SHELL_SPECIAL_CHARS.test(char)) {
      result += '\\' + char;
    } else {
      result += char;
    }
  }
  return result;
}

/**
 * Removes backslash escaping from the shared SHELL_SPECIAL_CHARS set, on any
 * platform. Unlike unescapePath this does not skip win32, for callers that
 * receive escaped tokens (e.g. session mentions) which must be normalized
 * regardless of OS. Kept as the single source of truth for the escape set so
 * platform-specific unescapers cannot drift from it.
 */
export function unescapeShellSpecials(value: string): string {
  return value.replace(UNESCAPE_REGEX, '$1');
}

/**
 * Unescapes special characters in a file path.
 * Removes backslash escaping from shell metacharacters.
 *
 * On Windows, backslashes are path separators, not shell escape characters
 * (PowerShell uses backtick, cmd.exe uses caret). Skipping unescaping on
 * win32 avoids corrupting valid absolute paths like C:\(v2)\file.txt.
 */
export function unescapePath(filePath: string): string {
  if (os.platform() === 'win32') {
    return filePath;
  }
  return unescapeShellSpecials(filePath);
}

const PROJECT_HASH_CACHE_MAX_ENTRIES = 512;
const projectHashCache = new Map<string, string>();

/**
 * Generates a unique hash for a project based on its root path.
 * On Windows, paths are case-insensitive, so we normalize to lowercase
 * to ensure the same physical path always produces the same hash.
 * @param projectRoot The absolute path to the project's root directory.
 * @returns A SHA256 hash of the project root path.
 */
export function getProjectHash(projectRoot: string): string {
  // On Windows, normalize path to lowercase for case-insensitive matching
  const normalizedPath =
    os.platform() === 'win32' ? projectRoot.toLowerCase() : projectRoot;
  const cached = projectHashCache.get(normalizedPath);
  if (cached !== undefined) {
    return cached;
  }
  const hash = crypto.createHash('sha256').update(normalizedPath).digest('hex');
  if (projectHashCache.size >= PROJECT_HASH_CACHE_MAX_ENTRIES) {
    const oldest = projectHashCache.keys().next().value;
    if (oldest !== undefined) projectHashCache.delete(oldest);
  }
  projectHashCache.set(normalizedPath, hash);
  return hash;
}

/**
 * Cap on the readable sanitized prefix, so key + hash + suffix stays inside the
 * common 255-byte filename limit.
 */
const MAX_PROJECT_KEY_PREFIX = 120;
const PROJECT_KEY_HASH_LENGTH = 16;

/**
 * Derives an injective, filesystem-safe directory name from a project path.
 *
 * `sanitizeCwd` alone is lossy: every non-alphanumeric character becomes `-`,
 * so sibling CJK basenames of equal length (e.g. `过山车`/`热气球`) collapse to
 * the same key. This appends a hash of the full path so distinct projects never
 * share a directory, while keeping a readable prefix for human inspection.
 *
 * @param projectRoot The absolute path to the project's root directory.
 * @returns `<sanitized prefix>-<hash>`.
 */
export function getProjectKey(projectRoot: string): string {
  const sanitized =
    sanitizeCwd(path.resolve(projectRoot)).slice(0, MAX_PROJECT_KEY_PREFIX) ||
    'root';
  return `${sanitized}-${getProjectHash(path.resolve(projectRoot)).slice(
    0,
    PROJECT_KEY_HASH_LENGTH,
  )}`;
}

/**
 * Sanitizes a directory path to create a safe project ID.
 *
 * - On Windows: normalizes to lowercase for case-insensitive matching
 * - Replaces all non-alphanumeric characters with hyphens
 *
 * This is lossy — prefer `getProjectKey` for anything that must be unique.
 *
 * This is used for:
 * - Creating project-specific directories
 * - Generating session IDs for debug logging during startup
 *
 * @param cwd - The directory path to sanitize
 * @returns A sanitized string safe for use as a project identifier
 */
export function sanitizeCwd(cwd: string): string {
  // On Windows, normalize to lowercase for case-insensitive matching
  const normalizedCwd = os.platform() === 'win32' ? cwd.toLowerCase() : cwd;
  return normalizedCwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * Checks if a path is a subpath of another path.
 * @param parentPath The parent path.
 * @param childPath The child path.
 * @returns True if childPath is a subpath of parentPath, false otherwise.
 */
export function isSubpath(parentPath: string, childPath: string): boolean {
  const isWindows = os.platform() === 'win32';
  const pathModule = isWindows ? path.win32 : path;

  // On Windows, path.relative is case-insensitive. On POSIX, it's case-sensitive.
  const relative = pathModule.relative(parentPath, childPath);

  return (
    !relative.startsWith(`..${pathModule.sep}`) &&
    relative !== '..' &&
    !pathModule.isAbsolute(relative)
  );
}

export function isSubpaths(parentPath: string[], childPath: string): boolean {
  return parentPath.some((p) => isSubpath(p, childPath));
}

/**
 * Follow a leading symlink chain at `inputPath` to its eventual target, even
 * when that target does not exist yet (a dangling link).
 *
 * Security-load-bearing: `fs.existsSync` follows links and reports a dangling
 * symlink as "missing". Relying on it lets an attacker pre-place
 * `decoy -> /outside/secret` (target absent) so the path classifies OUTSIDE the
 * allowed root — while the real operation follows the link INTO it. lstat/readlink
 * (no-follow) resolve the link target so classification matches where the bytes
 * actually come from or land.
 */
function resolveLeafSymlink(inputPath: string): string {
  const maxHops = 40; // POSIX SYMLOOP_MAX
  let current = path.resolve(inputPath);
  for (let i = 0; i < maxHops; i++) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return current; // missing or unreadable — nothing left to follow
    }
    if (!stat.isSymbolicLink()) {
      return current;
    }
    const target = fs.readlinkSync(current);
    if (path.isAbsolute(target)) {
      current = target;
    } else {
      // Resolve relative targets against the link's real parent so an
      // intermediate directory symlink can't mis-resolve the target.
      let parent: string;
      try {
        parent = fs.realpathSync(path.dirname(current));
      } catch {
        parent = path.dirname(current);
      }
      current = path.resolve(parent, target);
    }
  }
  return current; // chain too deep — caller still range-checks the result
}

/**
 * Canonicalize `inputPath` as far as the filesystem allows: resolve symlinks
 * across the existing prefix, then re-append the segments that do not exist
 * yet. Never throws — an unresolvable path degrades to its lexical form.
 *
 * Callers deciding containment must canonicalize the root the same way unless
 * that root is partly derived from repo-tracked contents, in which case
 * resolving it would let a checked-in symlink relocate the boundary.
 */
export function realpathNearestExisting(inputPath: string): string {
  // Resolve a leading (possibly dangling) symlink first so a dangling link into
  // an allowed root is classified by its target, not treated as a missing file.
  const resolved = resolveLeafSymlink(inputPath);
  const missingSegments: string[] = [];
  let current = resolved;

  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      return resolved;
    }
    missingSegments.unshift(path.basename(current));
    current = parent;
  }

  try {
    const realpath = fs.realpathSync.native ?? fs.realpathSync;
    return path.join(realpath(current), ...missingSegments);
  } catch {
    return resolved;
  }
}

export function isRedirectorRoutedPath(value: string): boolean {
  // NT junctions often readlink as `\??\UNC\host\share`. Treat that as `\\?\`.
  const slashes = value.replace(/\//g, '\\').replace(/^\\\?\?\\/, '\\\\?\\');
  if (/\\Device\\Mup\\/i.test(slashes)) {
    return true;
  }
  // On POSIX, `//repo/file` is a local absolute path, not SMB.
  const posixDoubleSlash =
    process.platform !== 'win32' &&
    !value.includes('\\') &&
    /^\/\//.test(value);
  if (
    !posixDoubleSlash &&
    (/^\\\\[^\\?]+(?:\\|$)/.test(slashes) ||
      /^\\\\\?\\[Uu][Nn][Cc]\\/.test(slashes))
  ) {
    return true;
  }
  // `\\?\C:\...` is a local drive; every other `\\?\` form (UNC, Mup,
  // GLOBALROOT, Volume GUID) can leave the machine via the redirector.
  return /^\\\\\?\\/.test(slashes) && !/^\\\\\?\\[A-Za-z]:\\/.test(slashes);
}

const REDIRECTOR_HOP_LIMIT = 40;

/** Whether a path may leave the machine or its route cannot be inspected. */
export function pathHasRedirectorHop(
  absolutePath: string,
  requireLocalVolume = false,
): boolean {
  return checkPathForRedirector(
    absolutePath,
    REDIRECTOR_HOP_LIMIT,
    requireLocalVolume,
  );
}

function checkPathForRedirector(
  absolutePath: string,
  remainingHops: number,
  requireLocalVolume: boolean,
): boolean {
  if (isRedirectorRoutedPath(absolutePath)) {
    return true;
  }
  const windows = process.platform === 'win32';
  const platformPath = windows ? path.win32 : path.posix;
  const absolute = platformPath.isAbsolute(absolutePath)
    ? absolutePath
    : platformPath.resolve(absolutePath);
  if (absolute !== absolutePath && isRedirectorRoutedPath(absolute))
    return true;

  let current = platformPath.parse(absolute).root;
  if (windows && requireLocalVolume) {
    const volume = platformPath.parse(platformPath.resolve(current)).root;
    if (!isKnownLocalWindowsVolume(volume)) return true;
  }
  const segments = absolute
    .slice(current.length)
    .split(windows ? /[\\/]/ : /\//)
    .filter(Boolean);
  // Windows can normalize traversal or ambiguous names differently from
  // the component-by-component walk.
  if (
    windows &&
    segments.some((segment) => segment !== '.' && /:|[. ]$/.test(segment))
  ) {
    return true;
  }

  for (const [index, segment] of segments.entries()) {
    current = platformPath.join(current, segment);
    if (segment === '.' || segment === '..') continue;

    try {
      if (!fs.lstatSync(current).isSymbolicLink()) continue;
      if (remainingHops === 0) return true;

      const target = fs.readlinkSync(current);
      if (isRedirectorRoutedPath(target)) return true;
      const destination = platformPath.isAbsolute(target)
        ? target
        : `${platformPath.dirname(current)}${platformPath.sep}${target}`;
      // Inspect the link target's ancestors before following the link.
      return checkPathForRedirector(
        [destination, ...segments.slice(index + 1)].join(platformPath.sep),
        remainingHops - 1,
        requireLocalVolume,
      );
    } catch (error) {
      // A missing component has no target to follow. Other failures leave
      // the path's route unknown.
      return (
        !isNodeError(error) ||
        (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')
      );
    }
  }
  return false;
}

/** Get the on-disk spelling of a path that can be resolved. */
export function tryRealpath(inputPath: string): string | undefined {
  try {
    return fs.realpathSync.native(inputPath);
  } catch {
    return undefined;
  }
}

async function resolveLeafSymlinkAsync(inputPath: string): Promise<string> {
  const maxHops = 40; // POSIX SYMLOOP_MAX
  let current = path.resolve(inputPath);
  for (let i = 0; i < maxHops; i++) {
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(current);
    } catch {
      return current; // missing or unreadable — nothing left to follow
    }
    if (!stat.isSymbolicLink()) {
      return current;
    }
    const target = await fs.promises.readlink(current);
    if (path.isAbsolute(target)) {
      current = target;
    } else {
      let parent: string;
      try {
        parent = await fs.promises.realpath(path.dirname(current));
      } catch {
        parent = path.dirname(current);
      }
      current = path.resolve(parent, target);
    }
  }
  return current; // chain too deep — caller still range-checks the result
}

/**
 * Promise-based {@link realpathNearestExisting} for callers on a shared event
 * loop (the daemon guard evaluates shell calls for every workspace/session).
 */
export async function realpathNearestExistingAsync(
  inputPath: string,
): Promise<string> {
  const resolved = await resolveLeafSymlinkAsync(inputPath);
  const missingSegments: string[] = [];
  let current = resolved;

  for (;;) {
    let exists = true;
    try {
      await fs.promises.access(current);
    } catch {
      exists = false;
    }
    if (exists) break;
    const parent = path.dirname(current);
    if (parent === current) {
      return resolved;
    }
    missingSegments.unshift(path.basename(current));
    current = parent;
  }

  try {
    return path.join(await fs.promises.realpath(current), ...missingSegments);
  } catch {
    return resolved;
  }
}

/**
 * Resolves a path with tilde (~) expansion and relative path resolution.
 * Handles tilde expansion for home directory and resolves relative paths
 * against the provided base directory or current working directory.
 *
 * @param baseDir The base directory to resolve relative paths against (defaults to current working directory)
 * @param relativePath The path to resolve (can be relative, absolute, or tilde-prefixed)
 * @returns The resolved absolute path
 */
export function resolvePath(
  baseDir: string | undefined = process.cwd(),
  relativePath: string,
): string {
  const expandedPath = expandTilde(relativePath);

  if (path.isAbsolute(expandedPath)) {
    return expandedPath;
  } else {
    return path.resolve(baseDir, expandedPath);
  }
}

export interface PathValidationOptions {
  /**
   * If true, allows both files and directories. If false (default), only allows directories.
   */
  allowFiles?: boolean;

  /**
   * If true, allows paths outside the workspace boundaries.
   * The caller is responsible for adjusting permissions (e.g. 'ask') for
   * external paths.
   */
  allowExternalPaths?: boolean;
}

/**
 * Validates that a resolved path exists within the workspace boundaries.
 *
 * @param config The configuration object containing workspace context
 * @param resolvedPath The absolute path to validate
 * @param options Validation options
 * @throws Error if the path is outside workspace boundaries, doesn't exist, or is not a directory (when allowFiles is false)
 */
export function validatePath(
  config: Config,
  resolvedPath: string,
  options: PathValidationOptions = {},
): void {
  const { allowFiles = false, allowExternalPaths = false } = options;
  const workspaceContext = config.getWorkspaceContext();
  const isWithinWorkspace =
    workspaceContext.isPathWithinWorkspace(resolvedPath);

  if (!allowExternalPaths && !isWithinWorkspace) {
    throw new Error('Path is not within workspace');
  }

  // For external paths where allowExternalPaths is true, skip filesystem checks.
  // The path may not exist locally on the current machine, and permissions for
  // external paths are handled at runtime rather than at validation time.
  if (allowExternalPaths && !isWithinWorkspace) {
    return;
  }

  let isDirectory = isDirectoryCache.get(resolvedPath);
  if (isDirectory === undefined) {
    try {
      isDirectory = fs.statSync(resolvedPath).isDirectory();
    } catch (error: unknown) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        throw new Error(`Path does not exist: ${resolvedPath}`);
      }
      throw error;
    }
    if (isDirectoryCache.size >= VALIDATE_PATH_CACHE_MAX) {
      const oldest = isDirectoryCache.keys().next().value;
      if (oldest !== undefined) isDirectoryCache.delete(oldest);
    }
    isDirectoryCache.set(resolvedPath, isDirectory);
  }
  if (!allowFiles && !isDirectory) {
    throw new Error(`Path is not a directory: ${resolvedPath}`);
  }
}

/**
 * Resolves a path relative to the workspace root and verifies that it exists
 * within the workspace boundaries defined in the config.
 *
 * @param config The configuration object
 * @param relativePath The relative path to resolve (optional, defaults to target directory)
 * @param options Validation options (e.g., allowFiles to permit file paths)
 */
export function resolveAndValidatePath(
  config: Config,
  relativePath?: string,
  options: PathValidationOptions = {},
): string {
  const targetDir = config.getTargetDir();

  if (!relativePath) {
    return targetDir;
  }

  const resolvedPath = resolvePath(targetDir, relativePath);
  validatePath(config, resolvedPath, options);
  return resolvedPath;
}
