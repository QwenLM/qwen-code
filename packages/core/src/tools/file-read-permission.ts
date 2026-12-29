/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { isAnyAutoMemPath } from '../memory/paths.js';
import type { PermissionDecision } from '../permissions/types.js';
import {
  isSubpath,
  isSubpaths,
  realpathNearestExisting,
  resolvePath,
} from '../utils/paths.js';
import { globPatternLeavesRoots } from './glob-native.js';

function isLocalWin32ExtendedDrivePath(filePath: string): boolean {
  // Narrow allowlist: only explicit local drive-letter extended-length/device
  // paths (`\\?\C:\...`, `\\.\C:\...`, and slash variants on win32) are local.
  // Every other `\\...` or `\??\...` namespace (`\\?\UNC\`, `\\?\Global\UNC\`,
  // `\\?\GLOBALROOT\Device\Mup\`, etc.) stays fail-closed as a network path.
  return process.platform === 'win32'
    ? /^[\\/]{2}[?.][\\/][A-Za-z]:[\\/]/.test(filePath)
    : /^\\{2}[?.]\\[A-Za-z]:[\\/]/.test(filePath);
}

function isNetworkPathSpelling(filePath: string): boolean {
  // Windows UNC & Win32/NT non-drive device namespaces (`\\server\share`,
  // `\\?\UNC\...`, `\\?\GLOBALROOT\...`, `\??\...`, or mixed-slash forms on
  // win32) and POSIX `/net` automount paths.
  if (isLocalWin32ExtendedDrivePath(filePath)) {
    return false;
  }
  if (process.platform === 'win32') {
    if (/^[\\/]{2}/.test(filePath) || /^[\\/]\?\?[\\/]/.test(filePath)) {
      return true;
    }
  } else if (/^\\\\/.test(filePath) || /^\\\?\?\\/.test(filePath)) {
    return true;
  }
  return process.platform === 'darwin'
    ? /^\/+net(?:\/|$)/i.test(filePath)
    : /^\/+net(?:\/|$)/.test(filePath);
}

function hasRawWin32DevicePrefix(filePath: string): boolean {
  return process.platform === 'win32'
    ? /^[\\/]{2}[?.][\\/]|^[\\/]\?\?[\\/]/.test(filePath)
    : /^[\\/]{2}[?.][\\/]|^\\\?\?[\\/]/.test(filePath);
}

function hasDotDotSegment(filePath: string): boolean {
  return /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(filePath);
}

function canonicalizeUncPrefix(filePath: string): string {
  return filePath
    .replace(/^[\\/]{2}[?.][\\/]UNC[\\/]/i, '\\\\')
    .replace(
      process.platform === 'win32'
        ? /^[\\/]\?\?[\\/]UNC[\\/]/i
        : /^\\\?\?[\\/]UNC[\\/]/i,
      '\\\\',
    );
}

function normalizeForSubpath(filePath: string): string {
  const canonical = canonicalizeUncPrefix(filePath);
  const normalized = canonical.startsWith('\\')
    ? path.win32.normalize(canonical)
    : path.normalize(canonical);
  return process.platform === 'win32' || process.platform === 'darwin'
    ? normalized.toLowerCase()
    : normalized;
}

function isSubpathCaseAware(parent: string, child: string): boolean {
  const normParent = normalizeForSubpath(parent);
  const normChild = normalizeForSubpath(child);
  if (normParent.startsWith('\\') || normChild.startsWith('\\')) {
    const rel = path.win32.relative(normParent, normChild);
    return (
      rel === '' ||
      (rel !== '..' &&
        !rel.startsWith('..\\') &&
        !path.win32.isAbsolute(rel) &&
        !rel.startsWith('\\'))
    );
  }
  return isSubpath(normParent, normChild);
}

function getWorkspaceDirs(config: Config): string[] {
  const dirs = new Set<string>();
  for (const dir of config.getWorkspaceContext?.()?.getDirectories?.() ?? []) {
    if (typeof dir === 'string' && dir.length > 0) dirs.add(dir);
  }
  const projectRoot = config.getProjectRoot?.();
  if (typeof projectRoot === 'string' && projectRoot.length > 0) {
    dirs.add(projectRoot);
  }
  const targetDir = config.getTargetDir?.();
  if (typeof targetDir === 'string' && targetDir.length > 0) {
    dirs.add(targetDir);
  }
  return [...dirs];
}

function getTrustedNetworkWorkspaceDirs(config: Config): string[] {
  return getWorkspaceDirs(config).filter(isNetworkPathSpelling);
}

function isWithinTrustedNetworkDirs(
  trustedNetworkDirs: readonly string[],
  candidate: string,
): boolean {
  if (hasRawWin32DevicePrefix(candidate) && hasDotDotSegment(candidate)) {
    return false;
  }
  return trustedNetworkDirs.some((dir) => isSubpathCaseAware(dir, candidate));
}

function isAncestorOfTrustedNetworkDirs(
  trustedNetworkDirs: readonly string[],
  candidate: string,
): boolean {
  return trustedNetworkDirs.some((dir) => isSubpathCaseAware(candidate, dir));
}

function splitPathPreservingDotDot(filePath: string): {
  root: string;
  segments: string[];
  win32: boolean;
} {
  const stripped = isLocalWin32ExtendedDrivePath(filePath)
    ? filePath.replace(/^[\\/]{2}[?.][\\/]/, '')
    : filePath;
  const win32 =
    stripped.startsWith('\\') ||
    /^[A-Za-z]:[\\/]/.test(stripped) ||
    process.platform === 'win32';
  const mod = win32 ? path.win32 : path.posix;
  const { root } = mod.parse(stripped);
  const segments = stripped
    .slice(root.length)
    .split(win32 ? /[\\/]+/ : /\/+/)
    .filter(Boolean);
  return { root, segments, win32 };
}

function joinWalkStack(
  root: string,
  stack: readonly string[],
  win32: boolean,
): string {
  if (stack.length === 0) {
    return root || (win32 ? '\\' : '/');
  }
  const sep = win32 ? '\\' : '/';
  const base = root.endsWith('/') || root.endsWith('\\') ? root : root + sep;
  return base + stack.join(sep);
}

interface SafePathWalkResult {
  resolvedPath: string;
  touchedNetwork: boolean;
  untrustedNetwork: boolean;
  tooManySymlinks: boolean;
}

/**
 * Walks a path left-to-right in kernel (`namei`) order so symlinks are always
 * expanded before any following `..` segment applies, while aborting before
 * `lstatSync` ever probes an untrusted remote share or `/net` automount.
 */
function walkPathSafely(
  requestedPath: string,
  trustedNetworkDirs: readonly string[] = [],
): SafePathWalkResult {
  // Raw Win32/NT device prefixes (`\\?\`, `\\.\`, `\??\`) do not collapse `..`
  // like standard paths; fail closed before resolving or probing.
  if (
    isNetworkPathSpelling(requestedPath) &&
    hasRawWin32DevicePrefix(requestedPath) &&
    hasDotDotSegment(requestedPath)
  ) {
    return {
      resolvedPath: requestedPath,
      touchedNetwork: true,
      untrustedNetwork: true,
      tooManySymlinks: false,
    };
  }

  // Match how the read tools resolve the caller-supplied path before opening:
  // collapse `..` on the initial input (never on symlink targets expanded below).
  const initialIsNetwork = isNetworkPathSpelling(requestedPath);
  const initialNormalized = initialIsNetwork
    ? (() => {
        const canonical = canonicalizeUncPrefix(requestedPath);
        return canonical.startsWith('\\')
          ? path.win32.resolve(canonical)
          : path.resolve(canonical);
      })()
    : isLocalWin32ExtendedDrivePath(requestedPath)
      ? requestedPath.replace(/^[\\/]{2}[?.][\\/]/, '')
      : path.resolve(requestedPath);

  let touchedNetwork =
    initialIsNetwork || isNetworkPathSpelling(initialNormalized);
  if (
    touchedNetwork &&
    !isWithinTrustedNetworkDirs(trustedNetworkDirs, initialNormalized)
  ) {
    return {
      resolvedPath: initialNormalized,
      touchedNetwork: true,
      untrustedNetwork: true,
      tooManySymlinks: false,
    };
  }

  let {
    root,
    segments: pending,
    win32,
  } = splitPathPreservingDotDot(initialNormalized);
  const stack: string[] = [];
  let missingDepth = 0;
  let symlinkHops = 0;

  while (pending.length > 0) {
    const segment = pending.shift()!;
    if (segment === '.') {
      continue;
    }
    if (segment === '..') {
      if (stack.length > 0) {
        stack.pop();
        if (missingDepth > 0) {
          missingDepth--;
        }
      }
      continue;
    }

    stack.push(segment);
    const candidate = joinWalkStack(root, stack, win32);

    if (isNetworkPathSpelling(candidate)) {
      touchedNetwork = true;
      const inTrusted = isWithinTrustedNetworkDirs(
        trustedNetworkDirs,
        candidate,
      );
      if (!inTrusted) {
        // Strict ancestors of a trusted network workspace (e.g. `/net`,
        // `/net/fileserver`, `/net/fileserver/share`) are traversed without
        // probing; stepping into any sibling host/share aborts immediately.
        if (isAncestorOfTrustedNetworkDirs(trustedNetworkDirs, candidate)) {
          continue;
        }
        return {
          resolvedPath: candidate,
          touchedNetwork: true,
          untrustedNetwork: true,
          tooManySymlinks: false,
        };
      }
    }

    if (missingDepth > 0) {
      missingDepth++;
      continue;
    }

    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(candidate);
    } catch {
      missingDepth = 1;
      continue;
    }

    if (!stat.isSymbolicLink()) {
      continue;
    }

    if (symlinkHops++ >= 40) {
      return {
        resolvedPath: candidate,
        touchedNetwork,
        untrustedNetwork: touchedNetwork,
        tooManySymlinks: true,
      };
    }

    let target: string;
    try {
      target = fs.readlinkSync(candidate);
    } catch {
      missingDepth = 1;
      continue;
    }

    // Pop the symlink entry itself so relative targets resolve against its parent.
    stack.pop();

    if (isNetworkPathSpelling(target)) {
      touchedNetwork = true;
      // Fail closed if a symlink target names a network path with `..` (e.g.
      // `/net/evil/share/../../trusted` or `\\?\UNC\evil\share\..\..\trusted`)
      // or points outside the trusted network workspace.
      if (
        hasDotDotSegment(target) ||
        !isWithinTrustedNetworkDirs(trustedNetworkDirs, target)
      ) {
        return {
          resolvedPath: target,
          touchedNetwork: true,
          untrustedNetwork: true,
          tooManySymlinks: false,
        };
      }
      const canonicalTarget = canonicalizeUncPrefix(target);
      const parsedTarget = splitPathPreservingDotDot(canonicalTarget);
      root = parsedTarget.root;
      win32 = parsedTarget.win32;
      stack.length = 0;
      pending = [...parsedTarget.segments, ...pending];
      continue;
    }

    const strippedTarget = isLocalWin32ExtendedDrivePath(target)
      ? target.replace(/^[\\/]{2}[?.][\\/]/, '')
      : target;
    const isAbsTarget = win32
      ? path.win32.isAbsolute(strippedTarget)
      : path.posix.isAbsolute(strippedTarget) ||
        isLocalWin32ExtendedDrivePath(target);
    if (isAbsTarget) {
      const parsedTarget = splitPathPreservingDotDot(strippedTarget);
      root = parsedTarget.root;
      win32 = parsedTarget.win32;
      stack.length = 0;
      pending = [...parsedTarget.segments, ...pending];
    } else {
      const rawTargetSegments = strippedTarget
        .split(win32 ? /[\\/]+/ : /\/+/)
        .filter(Boolean);
      pending = [...rawTargetSegments, ...pending];
    }
  }

  const resolvedPath = joinWalkStack(root, stack, win32);
  const untrustedNetwork =
    touchedNetwork &&
    !isWithinTrustedNetworkDirs(trustedNetworkDirs, resolvedPath);
  return {
    resolvedPath,
    touchedNetwork,
    untrustedNetwork,
    tooManySymlinks: false,
  };
}

export function isNetworkReadPath(filePath: string): boolean {
  return walkPathSafely(filePath).touchedNetwork;
}

/**
 * Checks whether a network/automount path stays inside a configured network
 * workspace without probing any untrusted remote share or automount.
 */
function isPathWithinTrustedNetworkWorkspace(
  config: Config,
  requestedPath: string,
): { touchedNetwork: boolean; allowed: boolean } {
  const workspaceContext = config.getWorkspaceContext?.();
  const hasWorkspaceDirs =
    typeof workspaceContext?.getDirectories === 'function';
  if (!hasWorkspaceDirs) {
    const walk = walkPathSafely(requestedPath);
    if (!walk.touchedNetwork) {
      return { touchedNetwork: false, allowed: false };
    }
    return {
      touchedNetwork: true,
      allowed:
        !walk.tooManySymlinks &&
        workspaceContext?.isPathWithinWorkspace(walk.resolvedPath) === true,
    };
  }
  const trustedNetworkDirs = getTrustedNetworkWorkspaceDirs(config);
  const walk = walkPathSafely(requestedPath, trustedNetworkDirs);
  if (!walk.touchedNetwork) {
    return { touchedNetwork: false, allowed: false };
  }
  if (walk.untrustedNetwork || walk.tooManySymlinks) {
    return { touchedNetwork: true, allowed: false };
  }
  return {
    touchedNetwork: true,
    allowed: workspaceContext.isPathWithinWorkspace(walk.resolvedPath),
  };
}

/**
 * Returns true when `requestedPath` targets a network/UNC share or POSIX `/net`
 * automount outside the user's configured workspace, without probing untrusted
 * remote hosts.
 */
export function isNetworkReadOutsideWorkspace(
  config: Config,
  requestedPath: string,
): boolean {
  const result = isPathWithinTrustedNetworkWorkspace(config, requestedPath);
  return result.touchedNetwork && !result.allowed;
}

/**
 * Pure POSIX containment check for remote execution environments (such as SSH)
 * whose prepared paths belong to a validated remote Linux workspace rather than
 * the local filesystem. Never probes local files.
 */
export function isPathWithinPosixWorkspace(
  candidatePath: string,
  remoteRoot: string,
): boolean {
  if (
    !candidatePath ||
    candidatePath.includes('\0') ||
    !remoteRoot.startsWith('/') ||
    remoteRoot.includes('\0') ||
    candidatePath.includes('\\')
  ) {
    return false;
  }
  const normalizedRoot = path.posix.resolve(remoteRoot);
  const resolvedCandidate = path.posix.resolve(normalizedRoot, candidatePath);
  const rel = path.posix.relative(normalizedRoot, resolvedCandidate);
  return (
    rel === '' ||
    (!path.posix.isAbsolute(rel) && rel !== '..' && !rel.startsWith('../'))
  );
}

/**
 * Lexical network-path check for a remote POSIX workspace. A path inside the
 * validated remote workspace (for example `/net/storage/project/src/a.ts`) is
 * allowed without forcing local network interaction, and local symlinks are
 * never consulted for remote paths.
 */
export function isNetworkReadOutsidePosixWorkspace(
  candidatePath: string,
  remoteRoot: string,
): boolean {
  if (isPathWithinPosixWorkspace(candidatePath, remoteRoot)) {
    return false;
  }
  return isNetworkPathSpelling(candidatePath);
}

function getWorkspaceAnchors(
  config: Config,
): Array<{ resolved: string; canonical: string }> {
  const resolvedDirs = new Set(
    getWorkspaceDirs(config).map((dir) => path.resolve(dir)),
  );
  return [...resolvedDirs].map((resolved) => ({
    resolved,
    canonical: realpathNearestExisting(resolved),
  }));
}

function getManagedReadRoots(
  config: Config,
  options: { includeCrossProjectReadRoots?: boolean } = {},
): string[] {
  // SYNC: Keep these base roots (with includeCrossProjectReadRoots: true) and
  // the auto-memory check below aligned with AcpAgent.buildAcpLocalReadRoots'
  // mirrored ReadFileTool group. ACP may append fallback-only roots after that
  // group.
  //
  // Roots are canonicalized too: resolving only the candidate would cost an
  // extra prompt whenever a root sits behind a symlink (macOS /var). Any root
  // whose lexical path sits inside a workspace directory (such as a workspace-
  // configured plansDirectory or workspace-relative runtimeOutputDir) is
  // dropped if canonicalization escapes that workspace anchor, preventing a
  // workspace symlink from promoting external directories to L3 'allow'.
  const storage = config.storage;
  const projectDir = storage?.getProjectDir?.();
  const candidates = [
    storage?.getProjectTempDir?.(),
    // Background subagent transcripts live under <projectDir>/subagents/ and
    // are advertised to the model as polling targets via read_file.
    projectDir ? path.join(projectDir, 'subagents') : undefined,
    ...(storage?.getUserSkillsDirs?.() ?? []),
    Storage.getUserExtensionsDir(),
    // User-scope saved workflows are also named in resume instructions.
    Storage.getUserWorkflowsDir(),
    // Workflow run artifacts: the resume journal the model is told to read before
    // diagnosing a result, the terminal snapshots, and the persisted copy of
    // a script the model wrote itself. Nothing else is written there, and
    // run-artifact paths are named in workflow results and notifications.
    storage?.getWorkflowRunsDir?.(),
    // Cross-project directories (global temp + default ~/.qwen/plans) are only
    // granted to single-file reads where the caller already names a specific
    // artifact path — never to directory search or listing tools.
    ...(options.includeCrossProjectReadRoots
      ? [Storage.getGlobalTempDir(), config.getPlansDir?.()]
      : []),
  ].filter(
    (root): root is string => typeof root === 'string' && root.length > 0,
  );

  const workspaceAnchors = getWorkspaceAnchors(config);
  return candidates.flatMap((root) => {
    const safe = resolveSafeLocalReadRoot(workspaceAnchors, root);
    return safe ? [safe.canonical] : [];
  });
}

function resolveSafeLocalReadRoot(
  workspaceAnchors: ReadonlyArray<{ resolved: string; canonical: string }>,
  root: string,
): { original: string; canonical: string } | undefined {
  if (!root || isNetworkReadPath(root)) {
    return undefined;
  }
  const resolved = path.resolve(root);
  const canonical = realpathNearestExisting(resolved);
  const escapesWorkspace = workspaceAnchors.some(
    (anchor) =>
      (isSubpathCaseAware(anchor.resolved, resolved) ||
        isSubpathCaseAware(anchor.canonical, resolved)) &&
      !isSubpathCaseAware(anchor.canonical, canonical),
  );
  return escapesWorkspace ? undefined : { original: root, canonical };
}

/**
 * Drops network-spelled roots and roots lexically inside a workspace directory
 * whose realpath escapes that workspace anchor, keeping the caller's original
 * root strings otherwise (for `AcpAgent.buildAcpLocalReadRoots` SYNC parity).
 */
export function filterSafeLocalReadRoots(
  config: Config,
  roots: readonly string[],
): string[] {
  const workspaceAnchors = getWorkspaceAnchors(config);
  return roots.flatMap((root) => {
    const safe = resolveSafeLocalReadRoot(workspaceAnchors, root);
    return safe ? [safe.original] : [];
  });
}

export function globPatternLeavesSearchRoots(
  config: Config,
  pattern: string,
  explicitPath?: string,
  remoteWorkspaceRoot?: string,
): boolean {
  const trimmedPath = explicitPath?.trim();
  if (remoteWorkspaceRoot !== undefined) {
    const root = trimmedPath
      ? path.posix.resolve(remoteWorkspaceRoot, trimmedPath)
      : path.posix.resolve(remoteWorkspaceRoot);
    return globPatternLeavesRoots(pattern, [root]);
  }
  const baseDir = config.getTargetDir?.() ?? config.getCwd?.() ?? '';
  if (trimmedPath) {
    return globPatternLeavesRoots(pattern, [
      path.resolve(resolvePath(baseDir, trimmedPath)),
    ]);
  }
  const workspaceContext = config.getWorkspaceContext?.();
  const roots = [baseDir, ...(workspaceContext?.getDirectories?.() ?? [])]
    .filter((dir): dir is string => Boolean(dir))
    .map((dir) => path.resolve(dir));
  return globPatternLeavesRoots(pattern, roots, (concretePrefix) => {
    const networkCheck = isPathWithinTrustedNetworkWorkspace(
      config,
      concretePrefix,
    );
    if (networkCheck.touchedNetwork) {
      return networkCheck.allowed;
    }
    const canonicalPrefix = realpathNearestExisting(
      path.resolve(concretePrefix),
    );
    return workspaceContext?.isPathWithinWorkspace?.(canonicalPrefix) ?? false;
  });
}

function isAllowedManagedReadPath(
  config: Config,
  requestedPath: string,
  options: { includeCrossProjectReadRoots?: boolean } = {},
): boolean {
  // Reject untrusted network/UNC targets before resolving symlinks so Windows
  // never probes a remote share over SMB during L3 checks. A checkout on a
  // share or automount is still allowed through workspace containment alone.
  const networkCheck = isPathWithinTrustedNetworkWorkspace(
    config,
    requestedPath,
  );
  if (networkCheck.touchedNetwork) {
    return networkCheck.allowed;
  }
  // Every allowed root below is agent-writable, so a lexical check classifies
  // a planted `link -> ~/.aws/credentials` by where it sits and grants 'allow'
  // with no prompt. Keep the leading path.resolve: it collapses `..` before any
  // link is followed, matching how the read tools resolve before opening, so
  // the decision and the open agree on which bytes are meant.
  const filePath = realpathNearestExisting(path.resolve(requestedPath));
  if (config.getWorkspaceContext().isPathWithinWorkspace(filePath)) {
    return true;
  }
  const allowedRoots = getManagedReadRoots(config, options);
  return (
    isSubpaths(allowedRoots, filePath) ||
    // isAnyAutoMemPath narrows to the managed auto-memory roots
    // (per-project + user-level under ~/.qwen/memories/) — never the
    // broad getMemoryBaseDir() — to avoid exposing sensitive ~/.qwen
    // files such as settings.json or OAuth credentials.
    //
    // Asymmetric with allowedRoots on purpose: the candidate is canonicalized
    // but the memory roots stay lexical. In local-memory mode that root sits
    // under a repo-tracked `.qwen/`, so canonicalizing it would let a checked-in
    // `.qwen -> /outside` relocate the allowed root — see
    // getAutoMemoryTrustedAnchor. Candidate-only is fail-closed and still
    // refuses a link planted inside the root.
    isAnyAutoMemPath(
      filePath,
      config.getTargetDir(),
      config.getProjectMemoryOwner?.(),
    )
  );
}

// Searching or listing a directory grants access to more than a single file,
// so keep cross-project global temp and plans directories out of default search
// grants while allowing Qwen's managed read roots (skills, extensions, project
// temp outputs, workflows, subagents, workflow runs, and auto-memory).
export function getSearchDefaultPermission(
  config: Config,
  requestedPath: string,
): PermissionDecision {
  return isAllowedManagedReadPath(config, requestedPath) ? 'allow' : 'ask';
}

export function getFileReadDefaultPermission(
  config: Config,
  requestedPath: string,
): PermissionDecision {
  return isAllowedManagedReadPath(config, requestedPath, {
    includeCrossProjectReadRoots: true,
  })
    ? 'allow'
    : 'ask';
}
