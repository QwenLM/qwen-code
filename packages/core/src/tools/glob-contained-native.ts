/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { escape } from 'glob';
import type { Minimatch } from 'minimatch';
import type { FileDiscoveryService } from '../services/fileDiscoveryService.js';
import {
  isRustSessionScanDisabled,
  recordSessionScannerOutcome,
  resolveSessionScanner,
  terminateSessionScannerChild,
  type SessionScannerSpawn,
} from '../services/session-scanner.js';
import { isSessionScannerWorkerEnabled } from '../services/session-scanner-worker.js';
import {
  tryOpenWorkerBackedChild,
  type WorkerBackedChild,
} from '../services/session-scanner-worker-ops.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getErrorMessage } from '../utils/errors.js';
import { isGitRepository } from '../utils/gitUtils.js';
import { isPathWithinRoot } from '../utils/workspaceContext.js';
import { prepareNativeGlobPattern } from './glob-native.js';
import type { GlobDirectorySearch, GlobPath } from './glob-search.js';

const debugLogger = createDebugLogger('GLOB');

const MAX_STDERR_BYTES = 64 * 1024;
const STREAM_DRAIN_BUDGET_MS = 4;
const STREAM_DRAIN_CHECK_STRIDE = 16;
const GLOB_MAGIC_SEGMENT_RE = /[*?[\]{}()!\\]/;

export type ContainedGlobNativeMode =
  | 'worker'
  | 'oneshot'
  | 'short-circuit'
  | 'fallback';

export interface ContainedGlobNativeEvent {
  mode: ContainedGlobNativeMode;
  reason?: string;
}

type ContainedGlobNativeHook = (event: ContainedGlobNativeEvent) => void;

const unsupportedWalkContainedBinaries = new Set<string>();
let spawnImpl: SessionScannerSpawn = spawn;
let nativeHookForTesting: ContainedGlobNativeHook | undefined;

export function resetContainedGlobNativeForTesting(): void {
  unsupportedWalkContainedBinaries.clear();
  spawnImpl = spawn;
  nativeHookForTesting = undefined;
}

export function setContainedGlobSpawnForTesting(
  fn: SessionScannerSpawn | undefined,
): void {
  spawnImpl = fn ?? spawn;
}

export function setContainedGlobNativeHookForTesting(
  hook: ContainedGlobNativeHook | undefined,
): void {
  nativeHookForTesting = hook;
}

function emitHook(mode: ContainedGlobNativeMode, reason?: string): void {
  nativeHookForTesting?.(reason === undefined ? { mode } : { mode, reason });
}

function getAbortReason(signal: AbortSignal): unknown {
  return (
    signal.reason ??
    new DOMException('The operation was aborted.', 'AbortError')
  );
}

function createTimeoutError(timeoutMs: number): Error {
  return new Error(
    `Glob search exceeded ${timeoutMs / 1000} seconds. Narrow the pattern or path and retry.`,
  );
}

function realpathOf(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function isInwardSymlink(
  candidate: string,
  canonicalRoots: readonly string[] | undefined,
): boolean {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(candidate);
  } catch {
    return false;
  }
  if (!lstat.isSymbolicLink()) {
    return false;
  }
  if (canonicalRoots === undefined) {
    return true;
  }
  const resolved = realpathOf(candidate);
  return (
    resolved !== null &&
    canonicalRoots.some(
      (root) =>
        isPathWithinRoot(resolved, root) || isPathWithinRoot(root, resolved),
    )
  );
}

function hasInwardSymlinkAncestorBetween(
  baseDir: string,
  targetPath: string,
  canonicalRoots: readonly string[] | undefined,
): boolean {
  const rel = path.relative(baseDir, targetPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return false;
  }
  const parts = rel.split(path.sep);
  let current = baseDir;
  for (const part of parts) {
    current = path.join(current, part);
    if (isInwardSymlink(current, canonicalRoots)) {
      return true;
    }
  }
  return false;
}

function resolveCaseInsensitiveEntries(
  parentDir: string,
  segment: string,
): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(parentDir, { withFileTypes: true });
  } catch {
    return [];
  }
  // `minimatch` nocase uses Unicode simple case folding, so `toLowerCase()`
  // misses equivalents such as ς/Σ, ſ/s and µ/μ.
  const matcher = new RegExp(
    `^${segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
    'iu',
  );
  return entries
    .filter((entry) => matcher.test(entry.name))
    .map((entry) => path.join(parentDir, entry.name));
}

function classifyLiteralDirPrefixSymlink(
  baseDir: string,
  pattern: string,
  canonicalRoots: readonly string[] | undefined,
): 'inward' | 'outward' | null {
  const parts = pattern.split('/');
  let current = baseDir;
  for (let i = 0; i < parts.length - 1; i++) {
    const segment = parts[i];
    if (!segment || GLOB_MAGIC_SEGMENT_RE.test(segment)) {
      break;
    }
    const resolved = resolveCaseInsensitiveEntries(current, segment);
    if (resolved.length === 0) {
      break;
    }
    if (resolved.length > 1) {
      // Two sibling entries match the segment case-insensitively; `nocase`
      // globbing may descend a symlinked sibling the native walk skips.
      return 'inward';
    }
    current = resolved[0];
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(current);
    } catch {
      break;
    }
    if (lstat.isSymbolicLink()) {
      if (canonicalRoots === undefined) {
        return 'inward';
      }
      return isInwardSymlink(current, canonicalRoots) ? 'inward' : 'outward';
    }
    if (!lstat.isDirectory()) {
      break;
    }
  }
  return null;
}

function mayTraverseSymlinkDirectory(patterns: readonly string[]): boolean {
  for (const pattern of patterns) {
    const parts = pattern.split('/');
    let seenWildcardOrGlobstar = false;
    let seenNonGlobstar = false;
    for (let i = 0; i < parts.length - 1; i++) {
      const segment = parts[i];
      if (!segment) {
        continue;
      }
      if (segment === '**') {
        // `glob` skips symlinked dirs for leading/trailing globstars, but a
        // globstar after any other segment still descends into them even
        // when only the final pattern segment follows.
        if (seenNonGlobstar) {
          return true;
        }
        seenWildcardOrGlobstar = true;
        continue;
      }
      seenNonGlobstar = true;
      if (GLOB_MAGIC_SEGMENT_RE.test(segment) || seenWildcardOrGlobstar) {
        return true;
      }
    }
  }
  return false;
}

type ContainedWalkPlan =
  | { shortCircuitEmpty: true; reason: string }
  | {
      shortCircuitEmpty: false;
      requestedSearchDir: string;
      canonicalSearchDir: string;
      matcher: Minimatch;
      args: string[];
      relSearchFromProject: string | null;
      applyFileDiscoveryPostFilter: boolean;
    };

function buildContainedWalkPlan(
  options: GlobDirectorySearch,
  fileService: FileDiscoveryService,
): ContainedWalkPlan | null {
  const requestedSearchDir = options.searchDir;
  const canonicalRoot =
    options.containmentRoot === undefined
      ? undefined
      : (realpathOf(options.containmentRoot) ?? undefined);
  if (options.containmentRoot !== undefined && canonicalRoot === undefined) {
    return { shortCircuitEmpty: true, reason: 'unresolvable_containment_root' };
  }
  const canonicalAllowedRoots =
    canonicalRoot === undefined
      ? undefined
      : [
          ...new Set([
            canonicalRoot,
            ...(options.allowedContainmentRoots ?? [])
              .map((r) => realpathOf(r))
              .filter((r): r is string => r !== null),
          ]),
        ];

  // Without containmentRoot, `glob-search.ts` passes `requestedSearchDir`
  // directly to `globStream(..., { follow: false })` and keeps its lexical
  // spelling for ignore filtering. A symlink anywhere in the search root's
  // ancestry would make the canonical native walk resolve outside the lexical
  // project root and skip that filtering, so fall back to JS.
  if (canonicalRoot === undefined) {
    const resolvedSearchDir = path.resolve(requestedSearchDir);
    const { root } = path.parse(resolvedSearchDir);
    let ancestor = root;
    for (const segment of path
      .relative(root, resolvedSearchDir)
      .split(path.sep)) {
      if (!segment) {
        continue;
      }
      ancestor = path.join(ancestor, segment);
      try {
        if (fs.lstatSync(ancestor).isSymbolicLink()) {
          return null;
        }
      } catch {
        return { shortCircuitEmpty: true, reason: 'missing_search_dir' };
      }
    }
  }

  const canonicalSearchDir = realpathOf(requestedSearchDir);
  if (canonicalSearchDir === null) {
    return { shortCircuitEmpty: true, reason: 'missing_search_dir' };
  }

  let searchStat: fs.Stats;
  try {
    searchStat = fs.statSync(canonicalSearchDir);
  } catch {
    return { shortCircuitEmpty: true, reason: 'unreadable_search_dir' };
  }
  if (!searchStat.isDirectory()) {
    return { shortCircuitEmpty: true, reason: 'not_a_directory' };
  }

  if (
    canonicalRoot !== undefined &&
    !isPathWithinRoot(canonicalSearchDir, canonicalRoot)
  ) {
    return { shortCircuitEmpty: true, reason: 'search_dir_escaped_root' };
  }

  let effectivePattern = options.pattern;
  const literalFullPath = path.join(canonicalSearchDir, effectivePattern);
  const literalWithinRoot =
    canonicalRoot === undefined ||
    isPathWithinRoot(literalFullPath, canonicalRoot);
  if (literalWithinRoot && fs.existsSync(literalFullPath)) {
    if (
      hasInwardSymlinkAncestorBetween(
        canonicalSearchDir,
        path.dirname(literalFullPath),
        canonicalAllowedRoots,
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

  const expandedPatterns =
    prepared.matcher.globSet.length > 0
      ? prepared.matcher.globSet
      : [effectivePattern];

  // `glob` traverses into a symlink named directly as a literal directory
  // prefix even with `follow: false`. Outward symlinks are pruned by
  // `escapesRoot` in both JS and Rust, so only an inward symlink prefix needs
  // to fall back to JS; an outward one can never match and stays on the fast
  // path.
  const traversablePatterns: string[] = [];
  for (const pattern of expandedPatterns) {
    const prefixKind = classifyLiteralDirPrefixSymlink(
      canonicalSearchDir,
      pattern,
      canonicalAllowedRoots,
    );
    if (prefixKind === 'inward') {
      return null;
    }
    if (prefixKind === 'outward') {
      continue;
    }
    traversablePatterns.push(pattern);
  }

  const fallbackOnDirSymlink = mayTraverseSymlinkDirectory(traversablePatterns);

  const resolvedProjectRoot = path.resolve(options.projectRoot);
  const canonicalProjectRoot =
    realpathOf(resolvedProjectRoot) ?? resolvedProjectRoot;
  const serviceProjectRoot = path.resolve(fileService.getProjectRoot());
  const canonicalServiceProjectRoot =
    realpathOf(serviceProjectRoot) ?? serviceProjectRoot;

  const withinProjectRoot = isPathWithinRoot(
    canonicalSearchDir,
    canonicalProjectRoot,
  );

  const respectGitIgnore =
    options.fileFilteringOptions.respectGitIgnore ?? true;
  const respectQwenIgnore =
    options.fileFilteringOptions.respectQwenIgnore ?? true;

  let relSearchFromProject: string | null = null;
  let applyFileDiscoveryPostFilter = false;
  const ignoreArgs: string[] = [];

  if (withinProjectRoot) {
    // If the injected FileDiscoveryService is bound to a different directory
    // than projectRoot, fall back so custom discovery mocks keep exact semantics.
    if (canonicalServiceProjectRoot !== canonicalProjectRoot) {
      return null;
    }

    const relSearchOs = path.relative(canonicalProjectRoot, canonicalSearchDir);
    const relSearchPosix = relSearchOs ? relSearchOs.replace(/\\/g, '/') : '';
    relSearchFromProject = relSearchPosix;

    if (relSearchPosix) {
      const parts = relSearchPosix.split('/');
      let prefix = '';
      for (const part of parts) {
        prefix = prefix ? `${prefix}/${part}` : part;
        try {
          if (
            fileService.shouldIgnoreFile(
              `${prefix}/`,
              options.fileFilteringOptions,
            )
          ) {
            return { shortCircuitEmpty: true, reason: 'ancestor_ignored' };
          }
        } catch {
          return null;
        }
      }
    }

    const gitIgnoreActive =
      respectGitIgnore && isGitRepository(canonicalProjectRoot);
    const qwenIgnoreActive =
      respectQwenIgnore && fileService.getQwenIgnorePatterns().length > 0;
    applyFileDiscoveryPostFilter = gitIgnoreActive || qwenIgnoreActive;

    if (gitIgnoreActive || qwenIgnoreActive) {
      ignoreArgs.push('--project-root', canonicalProjectRoot);
      if (gitIgnoreActive) {
        ignoreArgs.push('--respect-git-ignore');
      }
      if (qwenIgnoreActive) {
        for (const ignoreFilePath of fileService.getQwenIgnoreFilePaths()) {
          if (fs.existsSync(ignoreFilePath)) {
            ignoreArgs.push('--ignore-file', ignoreFilePath);
          }
        }
      }
    }
  }

  const args: string[] = ['--search-dir', canonicalSearchDir];
  if (canonicalRoot !== undefined) {
    args.push('--containment-root', canonicalRoot);
  }
  if (fallbackOnDirSymlink) {
    args.push('--fallback-on-dir-symlink');
  }
  args.push(...ignoreArgs);
  if (prepared.maxDepth !== undefined) {
    args.push('--max-depth', String(prepared.maxDepth));
  }

  return {
    shortCircuitEmpty: false,
    requestedSearchDir,
    canonicalSearchDir,
    matcher: prepared.matcher,
    args,
    relSearchFromProject,
    applyFileDiscoveryPostFilter,
  };
}

interface WalkStreamOutcome {
  ok: boolean;
  entries: GlobPath[];
  hitLimit: boolean;
  unsupportedSubcommand: boolean;
  fallbackReason?: string;
}

type ContainedWalkChild = ReturnType<SessionScannerSpawn> | WorkerBackedChild;

function consumeContainedWalkChild(
  child: ContainedWalkChild,
  plan: Extract<ContainedWalkPlan, { shortCircuitEmpty: false }>,
  options: GlobDirectorySearch,
  fileService: FileDiscoveryService,
  deadlineSignal: AbortSignal,
  getTerminalError: () => { error: unknown; kind: 'abort' | 'timeout' } | null,
): Promise<WalkStreamOutcome> {
  return new Promise<WalkStreamOutcome>((resolve, reject) => {
    let settled = false;
    let stopped = false;
    let hitLimit = false;
    let sawDone = false;
    let doneTruncated = false;
    let sawUnsupported = false;
    let malformedLine = false;
    let receivedAnyBytes = false;
    let childClosed = false;
    let closeCode: number | null = null;
    let closeSignal: NodeJS.Signals | null = null;
    let yieldHandle: ReturnType<typeof setImmediate> | undefined;
    let stderr = '';
    let pending = '';
    let pendingOffset = 0;
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    const entries: GlobPath[] = [];

    const relPrefixFromProject = plan.relSearchFromProject
      ? `${plan.relSearchFromProject}/`
      : '';

    const terminate = (forceImmediateKill = false) => {
      // Resume streams before killing so a paused PassThrough (from a 4ms
      // drain yield) cannot stall WorkerChildAdapter.waitStreamDrain('end').
      child.stdout?.resume();
      child.stderr?.resume();
      if (forceImmediateKill) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore ESRCH if the child already exited.
        }
        return;
      }
      terminateSessionScannerChild(child);
    };

    const cleanup = () => {
      deadlineSignal.removeEventListener('abort', onDeadlineAbort);
      if (yieldHandle !== undefined) {
        clearImmediate(yieldHandle);
        yieldHandle = undefined;
      }
    };

    const settleResolve = (outcome: WalkStreamOutcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const settleReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onDeadlineAbort = () => {
      stopped = true;
      terminate(true);
      const term = getTerminalError();
      if (term) {
        settleReject(term.error);
      }
    };

    const acceptEntry = (
      relFromSearch: string,
      parseMtime: () => number | undefined,
    ) => {
      if (!plan.matcher.match(relFromSearch)) {
        return;
      }

      if (plan.applyFileDiscoveryPostFilter) {
        const relFromProject = relPrefixFromProject
          ? `${relPrefixFromProject}${relFromSearch}`
          : relFromSearch;
        if (
          fileService.filterFiles(
            [relFromProject],
            options.fileFilteringOptions,
          ).length === 0
        ) {
          return;
        }
      }

      if (entries.length >= options.entryLimit) {
        hitLimit = true;
        stopped = true;
        terminate();
        return;
      }

      const full = path.join(plan.requestedSearchDir, relFromSearch);
      const mtimeMs = parseMtime();
      entries.push({
        fullpath: () => full,
        mtimeMs,
      });
    };

    const processLine = (line: string) => {
      if (!line || stopped) {
        return;
      }
      const firstChar = line.charCodeAt(0);
      if (firstChar === 0x7b /* '{' */) {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          malformedLine = true;
          stopped = true;
          terminate();
          return;
        }
        if (parsed['kind'] === 'done') {
          sawDone = true;
          doneTruncated = parsed['truncated'] === true;
        } else if (parsed['kind'] === 'unsupported') {
          sawUnsupported = true;
          stopped = true;
          terminate();
        } else {
          malformedLine = true;
          stopped = true;
          terminate();
        }
        return;
      }

      if (firstChar === 0x5b /* '[' */) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          malformedLine = true;
          stopped = true;
          terminate();
          return;
        }
        if (
          !Array.isArray(parsed) ||
          parsed.length < 2 ||
          typeof parsed[0] !== 'string'
        ) {
          malformedLine = true;
          stopped = true;
          terminate();
          return;
        }
        const mtimeRaw = parsed[1];
        acceptEntry(parsed[0], () =>
          typeof mtimeRaw === 'number' && Number.isFinite(mtimeRaw)
            ? mtimeRaw
            : undefined,
        );
        return;
      }

      const tabIdx = line.lastIndexOf('\t');
      if (tabIdx <= 0) {
        malformedLine = true;
        stopped = true;
        terminate();
        return;
      }
      const relFromSearch = line.slice(0, tabIdx);
      acceptEntry(relFromSearch, () => {
        const mtimeRaw = line.slice(tabIdx + 1);
        if (!mtimeRaw) {
          return undefined;
        }
        const parsed = Number(mtimeRaw);
        return Number.isFinite(parsed) ? parsed : undefined;
      });
    };

    const finishAfterClose = () => {
      const term = getTerminalError();
      if (term) {
        settleReject(term.error);
        return;
      }

      if (hitLimit) {
        settleResolve({
          ok: true,
          entries,
          hitLimit: true,
          unsupportedSubcommand: false,
        });
        return;
      }

      if (sawUnsupported) {
        settleResolve({
          ok: false,
          entries: [],
          hitLimit: false,
          unsupportedSubcommand: false,
          fallbackReason: 'unsupported_path',
        });
        return;
      }

      if (malformedLine) {
        settleResolve({
          ok: false,
          entries: [],
          hitLimit: false,
          unsupportedSubcommand: false,
          fallbackReason: 'malformed_frame',
        });
        return;
      }

      const unsupportedSubcommand =
        closeCode === 2 &&
        (stderr.includes('unknown subcommand') ||
          stderr.includes('unsupported_op'));

      if (
        closeCode === 0 &&
        closeSignal === null &&
        sawDone &&
        !doneTruncated
      ) {
        settleResolve({
          ok: true,
          entries,
          hitLimit: false,
          unsupportedSubcommand: false,
        });
        return;
      }

      settleResolve({
        ok: false,
        entries: [],
        hitLimit: false,
        unsupportedSubcommand,
        fallbackReason:
          !receivedAnyBytes && closeSignal === 'SIGKILL'
            ? 'sigkill-empty'
            : `exit:${String(closeCode)}:${String(closeSignal)}`,
      });
    };

    const drainPending = () => {
      yieldHandle = undefined;
      if (settled) {
        return;
      }
      const term = getTerminalError();
      if (term) {
        stopped = true;
        terminate(true);
        settleReject(term.error);
        return;
      }
      if (stopped) {
        if (childClosed) {
          finishAfterClose();
        }
        return;
      }

      const sliceStart = performance.now();
      let linesInSlice = 0;

      while (!stopped) {
        const nl = pending.indexOf('\n', pendingOffset);
        if (nl === -1) {
          break;
        }
        const lineEnd =
          nl > pendingOffset && pending.charCodeAt(nl - 1) === 0x0d /* '\r' */
            ? nl - 1
            : nl;
        const line = pending.slice(pendingOffset, lineEnd);
        pendingOffset = nl + 1;
        processLine(line);
        linesInSlice += 1;

        if (
          !stopped &&
          linesInSlice % STREAM_DRAIN_CHECK_STRIDE === 0 &&
          performance.now() - sliceStart >= STREAM_DRAIN_BUDGET_MS &&
          pending.indexOf('\n', pendingOffset) !== -1
        ) {
          // Compact already-consumed prefix before yielding so memory stays bounded.
          if (pendingOffset > 0) {
            pending = pending.slice(pendingOffset);
            pendingOffset = 0;
          }
          child.stdout?.pause();
          yieldHandle = setImmediate(drainPending);
          return;
        }
      }

      if (pendingOffset > 0) {
        pending = pending.slice(pendingOffset);
        pendingOffset = 0;
      }

      if (childClosed) {
        if (!stopped && pending.length > 0) {
          const tail = pending.endsWith('\r') ? pending.slice(0, -1) : pending;
          pending = '';
          processLine(tail);
        }
        finishAfterClose();
        return;
      }

      if (!stopped) {
        child.stdout?.resume();
      }
    };

    deadlineSignal.addEventListener('abort', onDeadlineAbort, { once: true });
    if (deadlineSignal.aborted) {
      onDeadlineAbort();
      return;
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stopped) {
        return;
      }
      receivedAnyBytes = true;
      const text =
        typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
      pending += text;
      if (yieldHandle === undefined) {
        drainPending();
      }
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length >= MAX_STDERR_BYTES) {
        return;
      }
      const text =
        typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
      stderr += text.slice(0, MAX_STDERR_BYTES - stderr.length);
    });

    child.on('error', (err: Error) => {
      const term = getTerminalError();
      if (term) {
        settleReject(term.error);
        return;
      }
      if (hitLimit) {
        settleResolve({
          ok: true,
          entries,
          hitLimit: true,
          unsupportedSubcommand: false,
        });
        return;
      }
      settleResolve({
        ok: false,
        entries: [],
        hitLimit: false,
        unsupportedSubcommand: false,
        fallbackReason: getErrorMessage(err),
      });
    });

    child.on(
      'close',
      (code: number | null, exitSignal: NodeJS.Signals | null) => {
        childClosed = true;
        closeCode = code;
        closeSignal = exitSignal;

        const term = getTerminalError();
        if (term) {
          settleReject(term.error);
          return;
        }

        if (!stopped) {
          pending += stdoutDecoder.end();
          const trailingStderr = stderrDecoder.end();
          if (trailingStderr && stderr.length < MAX_STDERR_BYTES) {
            stderr += trailingStderr.slice(0, MAX_STDERR_BYTES - stderr.length);
          }
        }

        if (yieldHandle === undefined) {
          drainPending();
        }
      },
    );
  });
}

/**
 * Attempts a containment-enforced native filesystem walk via Rust
 * `qwen-session-scan walk-contained` (persistent worker when active, one-shot
 * subprocess otherwise).
 *
 * Returns `null` when the native walker is unavailable, disabled, lacks the
 * `walk-contained` capability, or encounters a pattern/path edge case that must
 * fall back to the authoritative JS implementation.
 *
 * Throws directly (never returning `null`) when `signal` aborts or
 * `executionTimeoutMs` expires so timeouts/cancellations are never masked by a
 * JS fallback.
 */
export async function searchGlobDirectoryContainedNative(
  options: GlobDirectorySearch,
  fileService: FileDiscoveryService,
  signal: AbortSignal,
  executionTimeoutMs?: number,
): Promise<{ entries: GlobPath[]; hitLimit: boolean } | null> {
  if (signal.aborted) {
    throw getAbortReason(signal);
  }

  if (isRustSessionScanDisabled()) {
    emitHook('fallback', 'disabled');
    return null;
  }

  const binaryPath = resolveSessionScanner();
  if (!binaryPath || unsupportedWalkContainedBinaries.has(binaryPath)) {
    emitHook('fallback', 'binary_unavailable');
    return null;
  }

  const plan = buildContainedWalkPlan(options, fileService);
  if (!plan) {
    emitHook('fallback', 'plan_ineligible');
    return null;
  }

  if (plan.shortCircuitEmpty) {
    emitHook('short-circuit', plan.reason);
    return { entries: [], hitLimit: false };
  }

  const deadlineController = new AbortController();
  let timedOut = false;
  let outerAborted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const getTerminalError = (): {
    error: unknown;
    kind: 'abort' | 'timeout';
  } | null => {
    if (outerAborted || signal.aborted) {
      return { error: getAbortReason(signal), kind: 'abort' };
    }
    if (timedOut && executionTimeoutMs !== undefined) {
      return {
        error: createTimeoutError(executionTimeoutMs),
        kind: 'timeout',
      };
    }
    return null;
  };

  const onOuterAbort = () => {
    outerAborted = true;
    deadlineController.abort(getAbortReason(signal));
  };

  signal.addEventListener('abort', onOuterAbort, { once: true });
  if (executionTimeoutMs !== undefined) {
    timer = setTimeout(() => {
      timedOut = true;
      deadlineController.abort(createTimeoutError(executionTimeoutMs));
    }, executionTimeoutMs);
  }

  try {
    const workerChild =
      spawnImpl === spawn && isSessionScannerWorkerEnabled()
        ? await tryOpenWorkerBackedChild({
            binaryPath,
            op: 'walk-contained',
            args: plan.args,
            signal: deadlineController.signal,
            ...(executionTimeoutMs !== undefined
              ? { timeoutMs: executionTimeoutMs }
              : {}),
            hasStderr: true,
          })
        : undefined;

    const preTerm = getTerminalError();
    if (preTerm) {
      if (workerChild) {
        terminateSessionScannerChild(workerChild);
      }
      throw preTerm.error;
    }

    let child: ContainedWalkChild;
    let mode: 'worker' | 'oneshot';
    if (workerChild) {
      child = workerChild;
      mode = 'worker';
    } else {
      mode = 'oneshot';
      let spawned: ReturnType<SessionScannerSpawn>;
      try {
        spawned = spawnImpl(binaryPath, ['walk-contained', ...plan.args], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (error) {
        debugLogger.debug(
          `Native walk-contained spawn failed, falling back to JS: ${getErrorMessage(error)}`,
        );
        emitHook('fallback', 'spawn_error');
        return null;
      }
      child = spawned;
    }

    const outcome = await consumeContainedWalkChild(
      child,
      plan,
      options,
      fileService,
      deadlineController.signal,
      getTerminalError,
    );

    if (outcome.ok) {
      recordSessionScannerOutcome(binaryPath, 'healthy', 'walk-contained');
      emitHook(mode);
      return {
        entries: outcome.entries,
        hitLimit: outcome.hitLimit,
      };
    }

    if (outcome.unsupportedSubcommand) {
      unsupportedWalkContainedBinaries.add(binaryPath);
      debugLogger.debug(
        `Session scanner binary ${binaryPath} does not support walk-contained; caching JS fallback`,
      );
    } else if (outcome.fallbackReason === 'sigkill-empty') {
      recordSessionScannerOutcome(
        binaryPath,
        'sigkill-empty',
        'walk-contained',
      );
    } else {
      debugLogger.debug(
        `Native walk-contained fell back to JS (${outcome.fallbackReason ?? 'unknown'})`,
      );
    }
    emitHook('fallback', outcome.fallbackReason);
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onOuterAbort);
  }
}
