/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import {
  getAutoMemoryRoot,
  getUserAutoMemoryRoot,
  isAnyAutoMemPath,
} from '../memory/paths.js';
import type { PermissionDecision } from '../permissions/types.js';
import {
  isSubpath,
  isSubpaths,
  realpathNearestExisting,
  resolvePath,
} from '../utils/paths.js';
import {
  getGlobPatternConcreteTargets,
  globPatternLeavesRoots,
} from './glob-native.js';

const IS_WIN32 = process.platform === 'win32';
const IS_CASE_INSENSITIVE_FS = IS_WIN32 || process.platform === 'darwin';
// Narrow allowlist: only local drive-letter device paths (`\\?\C:\`, `\\.\C:\`)
// are local; all other `\\...` / `\??\...` namespaces fail closed as network.
const LOCAL_EXTENDED_DRIVE_RE = IS_WIN32
  ? /^[\\/]{2}[?.][\\/][A-Za-z]:[\\/]/
  : /^\\\\[?.]\\[A-Za-z]:[\\/]/;
const WIN_NET_PREFIX_RE = IS_WIN32
  ? /^(?:[\\/]{2}|[\\/]\?\?[\\/])/
  : /^\\(?:\\|\?\?\\)/;
const RAW_DEVICE_PREFIX_RE = IS_WIN32
  ? /^(?:[\\/]{2}[?.]|[\\/]\?\?)[\\/]/
  : /^(?:[\\/]{2}[?.]|\\\?\?)[\\/]/;
const UNC_DEVICE_PREFIX_RE = IS_WIN32
  ? /^(?:[\\/]{2}[?.]|[\\/]\?\?)[\\/]UNC[\\/]/i
  : /^(?:[\\/]{2}[?.]|\\\?\?)[\\/]UNC[\\/]/i;
const POSIX_NET_RE =
  process.platform === 'darwin' ? /^\/+net(?:\/|$)/i : /^\/+net(?:\/|$)/;
const DOT_DOT_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

const stripExtendedDrive = (p: string): string =>
  LOCAL_EXTENDED_DRIVE_RE.test(p) ? p.slice(4) : p;

function isNetworkPathSpelling(filePath: string): boolean {
  return (
    !LOCAL_EXTENDED_DRIVE_RE.test(filePath) &&
    (WIN_NET_PREFIX_RE.test(filePath) || POSIX_NET_RE.test(filePath))
  );
}

function isSubpathCaseAware(parent: string, child: string): boolean {
  const norm = (p: string) => {
    const c = p.replace(UNC_DEVICE_PREFIX_RE, '\\\\');
    const n = (c.startsWith('\\') ? path.win32 : path).normalize(c);
    return IS_CASE_INSENSITIVE_FS ? n.toLowerCase() : n;
  };
  const normParent = norm(parent);
  const normChild = norm(child);
  if (!normParent.startsWith('\\') && !normChild.startsWith('\\')) {
    return isSubpath(normParent, normChild);
  }
  const rel = path.win32.relative(normParent, normChild);
  return rel !== '..' && !rel.startsWith('..\\') && !path.win32.isAbsolute(rel);
}

function getWorkspaceDirs(config: Config): string[] {
  return [
    ...new Set(
      [
        ...(config.getWorkspaceContext?.()?.getDirectories?.() ?? []),
        config.getProjectRoot?.(),
        config.getTargetDir?.(),
      ].filter(
        (dir): dir is string => typeof dir === 'string' && dir.length > 0,
      ),
    ),
  ];
}

function isWithinTrustedNetworkDirs(
  trustedNetworkDirs: readonly string[],
  candidate: string,
): boolean {
  return (
    !(
      RAW_DEVICE_PREFIX_RE.test(candidate) && DOT_DOT_SEGMENT_RE.test(candidate)
    ) && trustedNetworkDirs.some((dir) => isSubpathCaseAware(dir, candidate))
  );
}

function splitPathPreservingDotDot(filePath: string) {
  const stripped = stripExtendedDrive(filePath);
  const win32 =
    IS_WIN32 || stripped.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(stripped);
  const { root } = (win32 ? path.win32 : path.posix).parse(stripped);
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
  if (stack.length === 0) return root || (win32 ? '\\' : '/');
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

// Walks left-to-right in kernel (`namei`) order so symlinks expand before
// trailing `..`, aborting before `lstatSync` ever probes an untrusted share.
function walkPathSafely(
  requestedPath: string,
  trustedNetworkDirs: readonly string[] = [],
): SafePathWalkResult {
  const untrusted = (resolvedPath: string): SafePathWalkResult => ({
    resolvedPath,
    touchedNetwork: true,
    untrustedNetwork: true,
    tooManySymlinks: false,
  });

  if (
    isNetworkPathSpelling(requestedPath) &&
    RAW_DEVICE_PREFIX_RE.test(requestedPath) &&
    DOT_DOT_SEGMENT_RE.test(requestedPath)
  ) {
    return untrusted(requestedPath);
  }

  const canonicalInput = requestedPath.replace(UNC_DEVICE_PREFIX_RE, '\\\\');
  const initialNormalized = LOCAL_EXTENDED_DRIVE_RE.test(requestedPath)
    ? requestedPath.slice(4)
    : (canonicalInput.startsWith('\\') ? path.win32 : path).resolve(
        canonicalInput,
      );

  let touchedNetwork =
    isNetworkPathSpelling(requestedPath) ||
    isNetworkPathSpelling(initialNormalized);
  if (
    touchedNetwork &&
    !isWithinTrustedNetworkDirs(trustedNetworkDirs, initialNormalized)
  ) {
    return untrusted(initialNormalized);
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
    if (segment === '.') continue;
    if (segment === '..') {
      if (stack.length > 0) {
        stack.pop();
        if (missingDepth > 0) missingDepth--;
      }
      continue;
    }

    stack.push(segment);
    const candidate = joinWalkStack(root, stack, win32);

    if (isNetworkPathSpelling(candidate)) {
      touchedNetwork = true;
      if (!isWithinTrustedNetworkDirs(trustedNetworkDirs, candidate)) {
        if (trustedNetworkDirs.some((d) => isSubpathCaseAware(candidate, d))) {
          continue;
        }
        return untrusted(candidate);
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
    if (!stat.isSymbolicLink()) continue;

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

    stack.pop();
    const isNetworkTarget = isNetworkPathSpelling(target);
    if (isNetworkTarget) {
      touchedNetwork = true;
      if (
        DOT_DOT_SEGMENT_RE.test(target) ||
        !isWithinTrustedNetworkDirs(trustedNetworkDirs, target)
      ) {
        return untrusted(target);
      }
    }

    const cleanTarget = stripExtendedDrive(
      target.replace(UNC_DEVICE_PREFIX_RE, '\\\\'),
    );
    if (
      isNetworkTarget ||
      LOCAL_EXTENDED_DRIVE_RE.test(target) ||
      (win32 ? path.win32 : path.posix).isAbsolute(cleanTarget)
    ) {
      const parsed = splitPathPreservingDotDot(cleanTarget);
      root = parsed.root;
      win32 = parsed.win32;
      stack.length = 0;
      pending.unshift(...parsed.segments);
    } else {
      pending.unshift(
        ...cleanTarget.split(win32 ? /[\\/]+/ : /\/+/).filter(Boolean),
      );
    }
  }

  const resolvedPath = joinWalkStack(root, stack, win32);
  return {
    resolvedPath,
    touchedNetwork,
    untrustedNetwork:
      touchedNetwork &&
      !isWithinTrustedNetworkDirs(trustedNetworkDirs, resolvedPath),
    tooManySymlinks: false,
  };
}

export function isNetworkReadPath(filePath: string): boolean {
  return walkPathSafely(filePath).touchedNetwork;
}

function isPathWithinTrustedNetworkWorkspace(
  config: Config,
  requestedPath: string,
): { touchedNetwork: boolean; allowed: boolean; resolvedPath: string } {
  const workspaceContext = config.getWorkspaceContext?.();
  const hasDirs = typeof workspaceContext?.getDirectories === 'function';
  const walk = walkPathSafely(
    requestedPath,
    hasDirs ? getWorkspaceDirs(config).filter(isNetworkPathSpelling) : [],
  );
  return {
    touchedNetwork: walk.touchedNetwork,
    resolvedPath: walk.resolvedPath,
    allowed:
      walk.touchedNetwork &&
      !walk.tooManySymlinks &&
      (!hasDirs || !walk.untrustedNetwork) &&
      workspaceContext?.isPathWithinWorkspace(walk.resolvedPath) === true,
  };
}

export function isNetworkReadOutsideWorkspace(
  config: Config,
  requestedPath: string,
  remoteWorkspaceRoot?: string,
): boolean {
  if (remoteWorkspaceRoot !== undefined) {
    return (
      !isPathWithinPosixWorkspace(requestedPath, remoteWorkspaceRoot) &&
      isNetworkPathSpelling(requestedPath)
    );
  }
  const result = isPathWithinTrustedNetworkWorkspace(config, requestedPath);
  return result.touchedNetwork && !result.allowed;
}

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
  const rel = path.posix.relative(
    normalizedRoot,
    path.posix.resolve(normalizedRoot, candidatePath),
  );
  return rel !== '..' && !rel.startsWith('../') && !path.posix.isAbsolute(rel);
}

function getWorkspaceAnchors(config: Config) {
  return [...new Set(getWorkspaceDirs(config).map((d) => path.resolve(d)))].map(
    (resolved) => ({
      resolved,
      canonical: realpathNearestExisting(resolved),
    }),
  );
}

function isWithinUserQwenDir(resolved: string, canonical: string): boolean {
  const qwenDir = Storage.getGlobalQwenDir();
  if (!qwenDir) return false;
  const qwenResolved = path.resolve(qwenDir);
  const qwenCanonical = realpathNearestExisting(qwenResolved);
  return (
    isSubpathCaseAware(qwenResolved, resolved) &&
    isSubpathCaseAware(qwenCanonical, canonical)
  );
}

function resolveSafeLocalReadRoot(
  workspaceAnchors: ReadonlyArray<{ resolved: string; canonical: string }>,
  root: string,
  options: { skipWorkspaceEscapeCheck?: boolean } = {},
): string | undefined {
  if (!root) return undefined;
  const walk = walkPathSafely(root);
  if (walk.touchedNetwork || walk.tooManySymlinks) return undefined;
  const resolved = path.resolve(root);
  const canonical = realpathNearestExisting(walk.resolvedPath);
  if (
    options.skipWorkspaceEscapeCheck ||
    isWithinUserQwenDir(resolved, canonical)
  ) {
    return canonical;
  }
  const escapesWorkspace = workspaceAnchors.some(
    (anchor) =>
      (isSubpathCaseAware(anchor.resolved, resolved) ||
        isSubpathCaseAware(anchor.canonical, resolved)) &&
      !isSubpathCaseAware(anchor.canonical, canonical),
  );
  return escapesWorkspace ? undefined : canonical;
}

function getManagedReadRoots(
  config: Config,
  options: { includeCrossProjectReadRoots?: boolean } = {},
): string[] {
  // SYNC: Keep base roots (includeCrossProjectReadRoots: true) and auto-memory
  // aligned with AcpAgent.buildAcpLocalReadRoots' mirrored ReadFileTool group.
  const storage = config.storage;
  const projectDir = storage?.getProjectDir?.();
  const anchors = getWorkspaceAnchors(config);
  const userOwnedRoots = [
    config.getExecutionEnvironment?.()?.outputDirectory,
    ...(storage?.getUserSkillsDirs?.() ?? []),
    Storage.getUserExtensionsDir(),
    Storage.getUserWorkflowsDir(),
  ];
  const configurableRoots = [
    storage?.getProjectTempDir?.(),
    projectDir ? path.join(projectDir, 'subagents') : undefined,
    storage?.getWorkflowRunsDir?.(),
    // Global temp and default ~/.qwen/plans stay single-file read-only, never search/list.
    ...(options.includeCrossProjectReadRoots
      ? [Storage.getGlobalTempDir(), config.getPlansDir?.()]
      : []),
  ];
  return [
    ...userOwnedRoots.map((root) =>
      root
        ? resolveSafeLocalReadRoot(anchors, root, {
            skipWorkspaceEscapeCheck: true,
          })
        : undefined,
    ),
    ...configurableRoots.map((root) =>
      root ? resolveSafeLocalReadRoot(anchors, root) : undefined,
    ),
  ].filter((root): root is string => root !== undefined);
}

export function filterSafeLocalReadRoots(
  config: Config,
  roots: readonly string[],
): string[] {
  const anchors = getWorkspaceAnchors(config);
  return roots.filter(
    (root) => resolveSafeLocalReadRoot(anchors, root) !== undefined,
  );
}

export function checkWorkspaceContainment(
  config: Config,
  candidate: string,
): { allowed: boolean; localCanonical?: string } {
  const networkCheck = isPathWithinTrustedNetworkWorkspace(config, candidate);
  if (networkCheck.touchedNetwork) return { allowed: networkCheck.allowed };
  // A link target can itself contain a directory link followed by '..'.
  // Preserve the walk's expansion order when checking the local boundary.
  const localCanonical = realpathNearestExisting(networkCheck.resolvedPath);
  return {
    allowed:
      config.getWorkspaceContext?.()?.isPathWithinWorkspace?.(localCanonical) ??
      false,
    localCanonical,
  };
}

export interface GlobLiteralExternalTarget {
  /** Caller-facing resolved target path (preserving symlink spelling). */
  targetPath: string;
  /** Canonical local target path when not an untrusted network path. */
  canonicalPath?: string;
}

/**
 * Returns concrete literal prefix targets of a glob pattern that resolve
 * outside the workspace, managed search roots, and the search directory
 * itself (for example, a literal symlink prefix like `sib/src/*.md` or
 * `{src,peek}/*`). Intra-workspace symlinks resolve inside the workspace and
 * are excluded.
 */
export function getGlobLiteralExternalTargets(
  config: Config,
  pattern: string,
  explicitPath?: string,
): GlobLiteralExternalTarget[] {
  const baseDir = config.getTargetDir?.() ?? config.getCwd?.() ?? '';
  const trimmedPath = explicitPath?.trim();
  const searchDirs = trimmedPath
    ? [path.resolve(resolvePath(baseDir, trimmedPath))]
    : [
        ...new Set(
          [
            baseDir,
            ...(config.getWorkspaceContext?.()?.getDirectories?.() ?? []),
          ]
            .filter((dir): dir is string => Boolean(dir))
            .map((dir) => path.resolve(dir)),
        ),
      ];
  if (searchDirs.length === 0) return [];

  const results: GlobLiteralExternalTarget[] = [];
  const seen = new Set<string>();

  for (const searchDir of searchDirs) {
    const searchWalk = walkPathSafely(searchDir);
    const canonicalSearchDir = searchWalk.touchedNetwork
      ? undefined
      : realpathNearestExisting(searchWalk.resolvedPath);
    for (const target of getGlobPatternConcreteTargets(pattern, searchDir)) {
      if (seen.has(target)) continue;
      seen.add(target);
      if (path.resolve(target) === searchDir) continue;
      const ws = checkWorkspaceContainment(config, target);
      if (ws.allowed) continue;
      if (ws.localCanonical === undefined) {
        results.push({ targetPath: target });
        continue;
      }
      if (
        canonicalSearchDir !== undefined &&
        isSubpathCaseAware(canonicalSearchDir, ws.localCanonical)
      ) {
        continue;
      }
      if (isAllowedManagedReadPath(config, target)) {
        continue;
      }
      results.push({
        targetPath: target,
        canonicalPath: ws.localCanonical,
      });
    }
  }
  return results;
}

function isAllowedManagedReadPath(
  config: Config,
  requestedPath: string,
  options: { includeCrossProjectReadRoots?: boolean } = {},
): boolean {
  const ws = checkWorkspaceContainment(config, requestedPath);
  if (ws.allowed || ws.localCanonical === undefined) return ws.allowed;
  const targetDir = config.getTargetDir?.() ?? config.getCwd?.() ?? '';
  return (
    isSubpaths(getManagedReadRoots(config, options), ws.localCanonical) ||
    // Auto-memory roots stay lexical on purpose so a repo-tracked `.qwen -> /outside`
    // symlink in local-memory mode cannot relocate the allowed boundary.
    (Boolean(targetDir) &&
      isAnyAutoMemPath(
        ws.localCanonical,
        targetDir,
        config.getProjectMemoryOwner?.(),
      ))
  );
}

/**
 * Resolves the nearest existing directory inside the workspace or managed
 * search root authorizing `candidatePath` (preserving the caller's spelling),
 * so path-less absolute globs execute inside and stay contained to that root.
 */
export function resolveAuthorizedGlobSearchDir(
  config: Config,
  candidatePath: string,
): string | undefined {
  const networkCheck = isPathWithinTrustedNetworkWorkspace(
    config,
    candidatePath,
  );
  if (networkCheck.touchedNetwork) {
    return networkCheck.allowed
      ? getWorkspaceDirs(config).find((dir) =>
          isSubpathCaseAware(dir, networkCheck.resolvedPath),
        )
      : undefined;
  }
  const resolved = path.resolve(candidatePath);
  const canonical = realpathNearestExisting(networkCheck.resolvedPath);
  const wsAnchor = getWorkspaceAnchors(config).find((anchor) =>
    isSubpathCaseAware(anchor.canonical, canonical),
  )?.canonical;
  const targetDir = config.getTargetDir?.() ?? config.getCwd?.() ?? '';
  const owner = config.getProjectMemoryOwner?.();
  const memRoots =
    targetDir && isAnyAutoMemPath(canonical, targetDir, owner)
      ? [getAutoMemoryRoot(targetDir, owner), getUserAutoMemoryRoot()]
      : [];
  const authRoot =
    wsAnchor ??
    getManagedReadRoots(config).find((r) => isSubpath(r, canonical)) ??
    memRoots.find((r) => isSubpath(r, canonical));
  if (!authRoot) return undefined;

  let dir = resolved;
  while (isSubpathCaseAware(authRoot, realpathNearestExisting(dir))) {
    try {
      if (fs.statSync(dir).isDirectory()) return dir;
    } catch {
      // Missing leaf or file — climb toward authRoot.
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return authRoot;
}

export function globPatternLeavesSearchRoots(
  config: Config,
  pattern: string,
  explicitPath?: string,
  remoteWorkspaceRoot?: string,
): boolean {
  const trimmedPath = explicitPath?.trim();
  if (remoteWorkspaceRoot !== undefined) {
    return globPatternLeavesRoots(pattern, [
      path.posix.resolve(remoteWorkspaceRoot, trimmedPath || '.'),
    ]);
  }
  const baseDir = config.getTargetDir?.() ?? config.getCwd?.() ?? '';
  if (trimmedPath) {
    return globPatternLeavesRoots(pattern, [
      path.resolve(resolvePath(baseDir, trimmedPath)),
    ]);
  }
  const roots = [
    baseDir,
    ...(config.getWorkspaceContext?.()?.getDirectories?.() ?? []),
  ]
    .filter((dir): dir is string => Boolean(dir))
    .map((dir) => path.resolve(dir));
  return globPatternLeavesRoots(pattern, roots, (prefix) =>
    isAllowedManagedReadPath(config, prefix),
  );
}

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
