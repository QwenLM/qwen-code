/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { escape } from 'glob';
import {
  GLOBSTAR,
  Minimatch,
  type MinimatchOptions,
  type ParseReturnFiltered,
} from 'minimatch';
import type { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getErrorMessage } from '../utils/errors.js';
import { findGitRoot } from '../utils/gitUtils.js';
import {
  buildSanitizedRipgrepEnv,
  isRipgrepThreadEagain,
  resolveHealthyRipgrep,
  withSingleRipgrepThread,
} from '../utils/ripgrepUtils.js';
import { isPathWithinRoot } from '../utils/workspaceContext.js';
import type { GlobDirectorySearch, GlobPath } from './glob-search.js';

const debugLogger = createDebugLogger('GLOB');

const NATIVE_STAT_CONCURRENCY = 32;
const MAX_STDERR_BYTES = 64 * 1024;
const RIPGREP_THREADS = '4';
const LITERAL_DOT_SEGMENT_RE = /(?:^|[/\\])\.\.?(?:[/\\]|$)/;
const WINDOWS_DRIVE_PREFIX_RE = /^[a-zA-Z]:/;
// On Windows, a leading backslash starts a drive-relative root or UNC path
// unless it is a glob metacharacter escape produced by `glob.escape()`.
const WINDOWS_ROOT_BACKSLASH_RE = /^\\(?:$|[^#*?!()[\]{}@+])/;
const GLOB_MAGIC_SEGMENT_RE = /[*?[\]{}()!\\]/;

interface PreparedNativePattern {
  matcher: Minimatch;
  maxDepth?: number;
}

type NativeWalkPlan =
  | { shortCircuitEmpty: true }
  | {
      shortCircuitEmpty: false;
      cwd: string;
      targetArg: string;
      requestedSearchDir: string;
      matcher: Minimatch;
      rgArgs: string[];
      applyQwenPostFilter: boolean;
    };

interface RipgrepWalkOutcome {
  ok: boolean;
  paths: string[];
  hitLimit: boolean;
  retrySingleThread: boolean;
  stderr: string;
}

// `fatal` keeps a filename that legitimately contains U+FFFD distinguishable
// from raw bytes that are not valid UTF-8 at all.
const pathDecoder = new TextDecoder('utf-8', { fatal: true });

function getAbortReason(signal: AbortSignal): unknown {
  return (
    signal.reason ??
    new DOMException('The operation was aborted.', 'AbortError')
  );
}

function segmentCanMatch(
  segment: ParseReturnFiltered,
  literal: string,
): boolean {
  return typeof segment === 'string'
    ? segment === literal
    : segment !== GLOBSTAR && segment.test(literal);
}

const NATIVE_MINIMATCH_OPTIONS: MinimatchOptions = {
  braceExpandMax: 10_000,
  dot: true,
  nocase: true,
  nocomment: true,
  nonegate: true,
  optimizationLevel: 2,
  platform: process.platform as MinimatchOptions['platform'],
};

export function prepareNativeGlobPattern(
  effectivePattern: string,
  platform: NodeJS.Platform = process.platform,
): PreparedNativePattern | null {
  // Reject literal `.` / `..` segments before Minimatch optimizationLevel 2
  // collapses `foo/../bar` or `./sub` into forms that diverge from `glob`.
  if (LITERAL_DOT_SEGMENT_RE.test(effectivePattern)) {
    return null;
  }

  const options: MinimatchOptions = {
    ...NATIVE_MINIMATCH_OPTIONS,
    platform: platform as MinimatchOptions['platform'],
  };

  let matcher: Minimatch;
  try {
    matcher = new Minimatch(effectivePattern, options);
  } catch {
    return null;
  }

  if (matcher.set.length === 0) {
    return { matcher };
  }

  for (const expanded of matcher.globSet) {
    if (
      expanded.startsWith('/') ||
      WINDOWS_DRIVE_PREFIX_RE.test(expanded) ||
      (platform === 'win32' && WINDOWS_ROOT_BACKSLASH_RE.test(expanded))
    ) {
      return null;
    }
  }

  let hasGlobstar = false;
  let maxDepth = 0;

  for (const row of matcher.set) {
    if (row.length === 0) {
      continue;
    }
    if (row[0] === '') {
      return null;
    }

    let rowHasGlobstar = false;
    for (const segment of row) {
      if (segment === GLOBSTAR) {
        rowHasGlobstar = true;
        hasGlobstar = true;
      } else if (
        segmentCanMatch(segment, '.') ||
        segmentCanMatch(segment, '..')
      ) {
        return null;
      }
    }

    if (!rowHasGlobstar && row.length > maxDepth) {
      maxDepth = row.length;
    }
  }

  return {
    matcher,
    ...(!hasGlobstar && maxDepth > 0 ? { maxDepth } : {}),
  };
}

const CONCRETE_GLOB_MAGIC_RE = /[*?[{]|[@+*?!]\(/;

function extractConcreteGlobPrefix(branch: string): string {
  const firstMagic = branch.search(CONCRETE_GLOB_MAGIC_RE);
  if (firstMagic === -1) return branch;
  const slash = Math.max(
    branch.lastIndexOf('/', firstMagic),
    branch.lastIndexOf('\\', firstMagic),
  );
  if (slash <= 0) return branch.startsWith('/') ? '/' : '.';
  if (slash === 2 && WINDOWS_DRIVE_PREFIX_RE.test(branch)) {
    return branch.slice(0, 3);
  }
  return branch.slice(0, slash);
}

const UNOPTIMIZED_MINIMATCH_OPTIONS: MinimatchOptions = {
  ...NATIVE_MINIMATCH_OPTIONS,
  optimizationLevel: 0,
};

/**
 * True when a glob pattern uses parent traversal whose destination cannot be
 * statically resolved before walking (a non-literal `..` segment such as
 * `[.][.]`, `@(..|a)`, or `\.\.`, a `..` segment after a wildcard like `*\/../*`,
 * a parse failure, or a Windows drive-relative path).
 */
export function globPatternHasDynamicParentTraversal(pattern: string): boolean {
  let matcher: Minimatch;
  try {
    matcher = new Minimatch(pattern, UNOPTIMIZED_MINIMATCH_OPTIONS);
  } catch {
    return true;
  }
  for (let i = 0; i < matcher.globSet.length; i++) {
    const branch = matcher.globSet[i]!;
    if (
      !path.isAbsolute(branch) &&
      process.platform === 'win32' &&
      WINDOWS_DRIVE_PREFIX_RE.test(branch)
    ) {
      return true;
    }
    const row = matcher.set[i];
    if (!row) return true;
    const rawSegments = branch.split(/[\\/]/);
    const aligned = rawSegments.length === row.length;
    let seenMagic = false;
    for (let j = 0; j < row.length; j++) {
      const raw = aligned ? rawSegments[j]! : undefined;
      const matchesParent = segmentCanMatch(row[j]!, '..');
      if (matchesParent && (seenMagic || raw !== '..')) {
        return true;
      }
      if (raw === undefined || CONCRETE_GLOB_MAGIC_RE.test(raw)) {
        seenMagic = true;
      }
    }
  }
  return false;
}

function stepPathInKernelOrder(baseDir: string, rawPath: string): string {
  let step = path.isAbsolute(rawPath) ? path.parse(rawPath).root : baseDir;
  const body = path.isAbsolute(rawPath)
    ? rawPath.slice(path.parse(rawPath).root.length)
    : rawPath;
  for (const seg of body.split(/[\\/]+/)) {
    if (!seg || seg === '.') continue;
    try {
      const realpath = fs.realpathSync.native ?? fs.realpathSync;
      step = realpath(step);
    } catch {
      // Keep lexical prefix once traversal enters missing segments.
    }
    step = seg === '..' ? path.dirname(step) : path.join(step, seg);
  }
  return step;
}

export function globPatternLeavesRoots(
  pattern: string,
  baseDirs: readonly string[],
  isAllowedTarget?: (concreteTarget: string) => boolean,
): boolean {
  if (baseDirs.length === 0) return true;
  let matcher: Minimatch;
  try {
    matcher = new Minimatch(pattern, NATIVE_MINIMATCH_OPTIONS);
  } catch {
    return true;
  }
  if (matcher.set.some((row) => row.some((s) => segmentCanMatch(s, '..')))) {
    return true;
  }
  return matcher.globSet.some((expanded) => {
    if (path.isAbsolute(expanded)) {
      if (LITERAL_DOT_SEGMENT_RE.test(expanded)) return true;
    } else if (
      process.platform === 'win32' &&
      WINDOWS_DRIVE_PREFIX_RE.test(expanded)
    ) {
      return true;
    }
    if (isAllowedTarget) {
      // Every branch is judged by its resolved target, never by lexical
      // containment: a workspace-relative spelling can be a symlink out of it.
      const prefix = extractConcreteGlobPrefix(expanded);
      return (
        path.isAbsolute(prefix)
          ? [prefix]
          : baseDirs.map((dir) => path.resolve(dir, prefix))
      ).some((target) => !isAllowedTarget(target));
    }
    return (
      path.isAbsolute(expanded) &&
      !baseDirs.some((root) => isPathWithinRoot(expanded, root))
    );
  });
}

export function globPatternLeavesRoot(pattern: string, root: string): boolean {
  return globPatternLeavesRoots(pattern, [root]);
}

export function getGlobPatternConcreteTargets(
  pattern: string,
  baseDirs: string | readonly string[],
  posixPaths = false,
): string[] {
  const dirs = typeof baseDirs === 'string' ? [baseDirs] : baseDirs;
  const pathMod = posixPaths ? path.posix : path;
  let branches: readonly string[];
  try {
    branches = new Minimatch(pattern, UNOPTIMIZED_MINIMATCH_OPTIONS).globSet;
  } catch {
    return [pattern];
  }
  const targets = new Set<string>();
  for (const branch of branches) {
    if (/^\\(?:\\|\?\?\\)/.test(branch)) {
      targets.add(branch);
      continue;
    }
    const prefix = extractConcreteGlobPrefix(branch);
    if (pathMod.isAbsolute(prefix)) {
      if (!posixPaths && LITERAL_DOT_SEGMENT_RE.test(prefix)) {
        targets.add(stepPathInKernelOrder(dirs[0] ?? '', prefix));
      } else {
        targets.add(prefix);
      }
      continue;
    }
    for (const baseDir of dirs) {
      if (!posixPaths && LITERAL_DOT_SEGMENT_RE.test(prefix)) {
        targets.add(stepPathInKernelOrder(baseDir, prefix));
      } else {
        targets.add(pathMod.resolve(baseDir, prefix));
      }
    }
  }
  return [...targets];
}

export function splitPathlessGlobBranches(pattern: string): {
  relativeBranches: string[];
  absoluteBranches: Array<{ pattern: string; prefix: string }>;
} | null {
  let branches: readonly string[];
  try {
    branches = new Minimatch(pattern, NATIVE_MINIMATCH_OPTIONS).globSet;
  } catch {
    return null;
  }
  const relativeBranches: string[] = [];
  const absoluteBranches: Array<{ pattern: string; prefix: string }> = [];
  for (const branch of branches) {
    if (
      path.isAbsolute(branch) ||
      (process.platform === 'win32' && WINDOWS_DRIVE_PREFIX_RE.test(branch))
    ) {
      absoluteBranches.push({
        pattern: branch,
        prefix: extractConcreteGlobPrefix(branch),
      });
    } else {
      relativeBranches.push(branch);
    }
  }
  return { relativeBranches, absoluteBranches };
}
function hasSymlinkAncestorBetween(
  baseDir: string,
  targetPath: string,
): boolean {
  const rel = path.relative(baseDir, targetPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return false;
  }
  const parts = rel.split(path.sep);
  let current = baseDir;
  for (const part of parts) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

function hasSymlinkedLiteralDirPrefix(
  baseDir: string,
  patterns: readonly string[],
): boolean {
  const checkedPrefixes = new Set<string>();
  for (const pattern of patterns) {
    const parts = pattern.split('/');
    let current = baseDir;
    let relPrefix = '';
    for (let i = 0; i < parts.length - 1; i++) {
      const segment = parts[i];
      if (!segment || GLOB_MAGIC_SEGMENT_RE.test(segment)) {
        break;
      }
      relPrefix = relPrefix ? `${relPrefix}/${segment}` : segment;
      current = path.join(current, segment);
      if (checkedPrefixes.has(relPrefix)) {
        continue;
      }
      checkedPrefixes.add(relPrefix);
      try {
        if (fs.lstatSync(current).isSymbolicLink()) {
          return true;
        }
      } catch {
        break;
      }
    }
  }
  return false;
}

function collectQwenIgnoreFiles(fileService: FileDiscoveryService): string[] {
  return fileService
    .getQwenIgnoreFilePaths()
    .filter((filePath) => fs.existsSync(filePath));
}

function buildNativeWalkPlan(
  options: GlobDirectorySearch,
  fileService: FileDiscoveryService,
): NativeWalkPlan | null {
  if (options.containmentRoot !== undefined) {
    return null;
  }

  const requestedSearchDir = options.searchDir;
  const resolvedSearchDir = path.resolve(requestedSearchDir);
  const resolvedProjectRoot = path.resolve(options.projectRoot);

  let searchDirStat: fs.Stats;
  try {
    searchDirStat = fs.lstatSync(resolvedSearchDir);
  } catch {
    return null;
  }
  if (!searchDirStat.isDirectory() || searchDirStat.isSymbolicLink()) {
    return null;
  }

  let effectivePattern = options.pattern;
  const literalFullPath = path.join(resolvedSearchDir, effectivePattern);
  let literalStat: fs.Stats | null = null;
  try {
    literalStat = fs.lstatSync(literalFullPath);
  } catch {
    literalStat = null;
  }
  if (literalStat !== null) {
    // rg --files omits symlinks; fall back so literal symlinks and paths
    // reached through a symlinked directory segment preserve glob semantics.
    if (
      literalStat.isSymbolicLink() ||
      hasSymlinkAncestorBetween(
        resolvedSearchDir,
        path.dirname(literalFullPath),
      )
    ) {
      return null;
    }
    effectivePattern = escape(effectivePattern);
  }

  const prepared = prepareNativeGlobPattern(effectivePattern);
  if (!prepared) {
    return null;
  }

  // `glob` enters a symlink named directly as a literal path prefix even with
  // `follow: false`; `rg --files` never enters symlinks without `--follow`.
  if (
    hasSymlinkedLiteralDirPrefix(
      resolvedSearchDir,
      prepared.matcher.globSet.length > 0
        ? prepared.matcher.globSet
        : [effectivePattern],
    )
  ) {
    return null;
  }

  const withinProjectRoot = isPathWithinRoot(
    resolvedSearchDir,
    resolvedProjectRoot,
  );
  const ignoreArgs: string[] = [];
  let cwd = resolvedSearchDir;
  let targetArg = '.';
  let applyQwenPostFilter = false;

  if (!withinProjectRoot) {
    ignoreArgs.push('--no-ignore');
  } else {
    if (path.resolve(fileService.getProjectRoot()) !== resolvedProjectRoot) {
      return null;
    }

    const relSearchDir = path.relative(resolvedProjectRoot, resolvedSearchDir);
    if (relSearchDir) {
      const relSearchParts = relSearchDir.split(path.sep);
      let currentAbs = resolvedProjectRoot;
      const relPartsPosix: string[] = [];
      for (const part of relSearchParts) {
        currentAbs = path.join(currentAbs, part);
        relPartsPosix.push(part);
        try {
          if (fs.lstatSync(currentAbs).isSymbolicLink()) {
            return null;
          }
        } catch {
          return null;
        }
        try {
          if (
            fileService.shouldIgnoreFile(
              `${relPartsPosix.join('/')}/`,
              options.fileFilteringOptions,
            )
          ) {
            return { shortCircuitEmpty: true };
          }
        } catch {
          return null;
        }
      }
      cwd = resolvedProjectRoot;
      targetArg = relPartsPosix.join('/');
    }

    const respectGitIgnore =
      options.fileFilteringOptions.respectGitIgnore ?? true;
    if (!respectGitIgnore) {
      ignoreArgs.push('--no-ignore');
    } else {
      const gitRoot = findGitRoot(resolvedProjectRoot);
      if (gitRoot === null) {
        ignoreArgs.push('--no-ignore');
      } else if (path.resolve(gitRoot) === resolvedProjectRoot) {
        // rg stops parent .gitignore traversal at projectRoot/.git, so keeping
        // parent traversal enabled preserves projectRoot/.gitignore when
        // walking a subdirectory while isolating outer directories.
        ignoreArgs.push(
          '--no-ignore-global',
          '--no-ignore-dot',
          '--glob=!.git',
          '--glob=!.git/**',
        );
      } else if (!relSearchDir) {
        // projectRoot sits inside a parent git repository; GitIgnoreParser
        // only reads ignore files starting at projectRoot, never above it.
        ignoreArgs.push(
          '--no-ignore-parent',
          '--no-ignore-global',
          '--no-ignore-dot',
          '--no-require-git',
          '--glob=!.git',
          '--glob=!.git/**',
        );
      } else {
        return null;
      }
    }

    const respectQwenIgnore =
      options.fileFilteringOptions.respectQwenIgnore ?? true;
    if (respectQwenIgnore) {
      const qwenPatterns = fileService.getQwenIgnorePatterns();
      if (qwenPatterns.length > 0) {
        applyQwenPostFilter = true;
        // Pass root ignore files via --ignore-file for native subtree pruning.
        // Because --ignore-file has lower precedence than .gitignore and later
        // --ignore-file negations can override earlier ones, matched paths are
        // still verified by `shouldQwenIgnoreFile` to preserve OR semantics.
        for (const ignoreFilePath of collectQwenIgnoreFiles(fileService)) {
          ignoreArgs.push('--ignore-file', ignoreFilePath);
        }
      }
    }
  }

  const rgArgs = [
    '--files',
    '--hidden',
    '--null',
    '--no-messages',
    '--path-separator',
    '/',
    '--threads',
    RIPGREP_THREADS,
    ...ignoreArgs,
    ...(prepared.maxDepth !== undefined
      ? ['--max-depth', String(prepared.maxDepth)]
      : []),
    '--',
    targetArg,
  ];

  return {
    shortCircuitEmpty: false,
    cwd,
    targetArg,
    requestedSearchDir,
    matcher: prepared.matcher,
    rgArgs,
    applyQwenPostFilter,
  };
}

async function runRipgrepFileWalk(
  command: string,
  rgArgs: readonly string[],
  plan: Extract<NativeWalkPlan, { shortCircuitEmpty: false }>,
  entryLimit: number,
  fileService: FileDiscoveryService,
  signal: AbortSignal,
): Promise<RipgrepWalkOutcome> {
  signal.throwIfAborted();

  return new Promise<RipgrepWalkOutcome>((resolve, reject) => {
    let settled = false;
    let stopped = false;
    let hitLimit = false;
    let pending: Buffer = Buffer.alloc(0);
    let stderr = '';
    const matchedPaths: string[] = [];
    const targetPrefix = plan.targetArg === '.' ? '' : `${plan.targetArg}/`;

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, rgArgs, {
        cwd: plan.cwd,
        env: buildSanitizedRipgrepEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        ok: false,
        paths: [],
        hitLimit: false,
        retrySingleThread: false,
        stderr: getErrorMessage(error),
      });
      return;
    }

    const terminateChild = () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore ESRCH if the child already exited.
      }
    };

    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };

    const settleResolve = (outcome: RipgrepWalkOutcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const settleReject = (reason: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(reason);
    };

    const onAbort = () => {
      stopped = true;
      terminateChild();
    };

    const processRawPath = (raw: string) => {
      if (!raw || stopped) {
        return;
      }
      const normalized = raw.startsWith('./') ? raw.slice(2) : raw;
      let relFromSearchDir: string;
      let relFromProjectRoot: string;
      if (targetPrefix) {
        if (!normalized.startsWith(targetPrefix)) {
          return;
        }
        relFromSearchDir = normalized.slice(targetPrefix.length);
        relFromProjectRoot = normalized;
      } else {
        relFromSearchDir = normalized;
        relFromProjectRoot = normalized;
      }
      if (!relFromSearchDir) {
        return;
      }
      if (!plan.matcher.match(relFromSearchDir)) {
        return;
      }
      if (
        plan.applyQwenPostFilter &&
        fileService.shouldQwenIgnoreFile(relFromProjectRoot)
      ) {
        return;
      }
      if (matchedPaths.length >= entryLimit) {
        hitLimit = true;
        stopped = true;
        terminateChild();
        return;
      }
      matchedPaths.push(path.join(plan.requestedSearchDir, relFromSearchDir));
    };

    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }

    // Consume raw bytes with a strict decoder: undecodable entries are skipped
    // rather than conflated with a legitimate U+FFFD filename or fabricated.
    const consumePending = (flushRemainder: boolean) => {
      let start = 0;
      for (;;) {
        const end = pending.indexOf(0, start);
        if (end === -1) {
          break;
        }
        const slice = pending.subarray(start, end);
        start = end + 1;
        if (!decodeAndProcess(slice)) {
          pending = Buffer.alloc(0);
          return;
        }
      }
      pending = start === 0 ? pending : pending.subarray(start);
      if (flushRemainder && pending.length > 0) {
        const slice = pending;
        pending = Buffer.alloc(0);
        decodeAndProcess(slice);
      }
    };

    const decodeAndProcess = (slice: Buffer): boolean => {
      let raw: string;
      try {
        raw = pathDecoder.decode(slice);
      } catch {
        // Skip undecodable entries instead of aborting the whole walk; a
        // legitimate same-named U+FFFD path (if present) is kept and counted once.
        return true;
      }
      processRawPath(raw);
      return !stopped;
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stopped) {
        return;
      }
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      consumePending(false);
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length >= MAX_STDERR_BYTES) {
        return;
      }
      stderr += chunk.slice(0, MAX_STDERR_BYTES - stderr.length);
    });

    child.on('error', (error) => {
      if (signal.aborted) {
        settleReject(getAbortReason(signal));
        return;
      }
      settleResolve({
        ok: false,
        paths: [],
        hitLimit: false,
        retrySingleThread: false,
        stderr: getErrorMessage(error),
      });
    });

    child.on('close', (code) => {
      if (signal.aborted) {
        settleReject(getAbortReason(signal));
        return;
      }
      if (stopped && hitLimit) {
        settleResolve({
          ok: true,
          paths: matchedPaths,
          hitLimit: true,
          retrySingleThread: false,
          stderr,
        });
        return;
      }
      if (!stopped) {
        consumePending(true);
      }
      if (hitLimit) {
        settleResolve({
          ok: true,
          paths: matchedPaths,
          hitLimit: true,
          retrySingleThread: false,
          stderr,
        });
        return;
      }
      // ripgrep exits 0 on matches, 1 on empty walk / no matches, and 2 with
      // empty stderr under --no-messages when unreadable subdirs were skipped.
      if (code === 0 || code === 1 || (code === 2 && stderr.trim() === '')) {
        settleResolve({
          ok: true,
          paths: matchedPaths,
          hitLimit: false,
          retrySingleThread: false,
          stderr,
        });
        return;
      }
      settleResolve({
        ok: false,
        paths: [],
        hitLimit: false,
        retrySingleThread: isRipgrepThreadEagain(stderr),
        stderr,
      });
    });
  });
}

async function statEntriesWithConcurrency(
  filePaths: readonly string[],
  signal: AbortSignal,
): Promise<GlobPath[]> {
  if (filePaths.length === 0) {
    return [];
  }

  const mtimes = new Array<number | undefined>(filePaths.length);
  let nextIndex = 0;
  const workerCount = Math.min(NATIVE_STAT_CONCURRENCY, filePaths.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < filePaths.length) {
        signal.throwIfAborted();
        const index = nextIndex++;
        try {
          const stats = await fsPromises.lstat(filePaths[index]);
          mtimes[index] = stats.mtimeMs;
        } catch {
          mtimes[index] = undefined;
        }
      }
    }),
  );

  signal.throwIfAborted();
  return filePaths.map((filePath, index) => ({
    fullpath: () => filePath,
    mtimeMs: mtimes[index],
  }));
}

/**
 * Attempts to run a directory glob using ripgrep's native parallel file walker
 * paired with streaming Minimatch filtering. Returns `null` when the query
 * should fall back to the JavaScript `globStream` implementation.
 */
export async function searchGlobDirectoryNative(
  options: GlobDirectorySearch,
  fileService: FileDiscoveryService,
  signal: AbortSignal,
  useBuiltinRipgrep: boolean = true,
): Promise<{ entries: GlobPath[]; hitLimit: boolean } | null> {
  signal.throwIfAborted();

  const plan = buildNativeWalkPlan(options, fileService);
  if (plan === null) {
    return null;
  }
  if (plan.shortCircuitEmpty) {
    return { entries: [], hitLimit: false };
  }

  let selection;
  try {
    selection = await resolveHealthyRipgrep(useBuiltinRipgrep, signal);
  } catch (error) {
    if (signal.aborted) {
      throw getAbortReason(signal);
    }
    debugLogger.debug(
      `Native glob falling back to JS (ripgrep resolution failed): ${getErrorMessage(error)}`,
    );
    return null;
  }
  if (!selection) {
    return null;
  }

  let outcome = await runRipgrepFileWalk(
    selection.command,
    plan.rgArgs,
    plan,
    options.entryLimit,
    fileService,
    signal,
  );

  if (!outcome.ok && outcome.retrySingleThread && !signal.aborted) {
    const retryArgs = withSingleRipgrepThread(plan.rgArgs, RIPGREP_THREADS);
    if (retryArgs) {
      outcome = await runRipgrepFileWalk(
        selection.command,
        retryArgs,
        plan,
        options.entryLimit,
        fileService,
        signal,
      );
    }
  }

  if (!outcome.ok) {
    debugLogger.debug(
      `Native glob falling back to JS (ripgrep walk failed): ${outcome.stderr.trim() || 'unknown error'}`,
    );
    return null;
  }

  const entries = await statEntriesWithConcurrency(outcome.paths, signal);
  return { entries, hitLimit: outcome.hitLimit };
}
