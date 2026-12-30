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
import { isPathWithinRoot } from '../utils/workspaceContext.js';
import {
  getGlobPatternConcreteTargets,
  globPatternLeavesRoots,
} from './glob-native.js';

function isSubpathCaseAware(parent: string, child: string): boolean {
  return process.platform === 'win32' || process.platform === 'darwin'
    ? isSubpath(parent.toLowerCase(), child.toLowerCase())
    : isSubpath(parent, child);
}

function isNetworkPathSpelling(filePath: string): boolean {
  if (/^(?:\\\\(?!\?[\\/][A-Za-z]:)|\\\?\?\\UNC\\)/i.test(filePath)) {
    return true;
  }
  if (process.platform === 'win32' && /^\/\//.test(filePath)) {
    return true;
  }
  return /^\/net(?:\/|$)/i.test(
    path.posix.normalize(filePath.replaceAll('\\', '/')),
  );
}

export function isNetworkReadPath(filePath: string): boolean {
  return (
    isNetworkPathSpelling(filePath) ||
    isNetworkPathSpelling(realpathNearestExisting(filePath))
  );
}

export function isPathWithinPosixWorkspace(
  candidatePath: string,
  remoteWorkspaceRoot: string,
): boolean {
  if (!remoteWorkspaceRoot || /[\0\\]/.test(candidatePath)) return false;
  const root = path.posix.resolve('/', remoteWorkspaceRoot);
  const resolved = path.posix.resolve(root, candidatePath);
  const rel = path.posix.relative(root, resolved);
  return rel === '' || (!rel.startsWith('..') && !path.posix.isAbsolute(rel));
}

function isWithinNetworkRoot(candidate: string, root: string): boolean {
  if (process.platform === 'win32') {
    return isPathWithinRoot(candidate.toLowerCase(), root.toLowerCase());
  }
  return isPathWithinRoot(candidate, root);
}

function isWithinNetworkWorkspace(config: Config, target: string): boolean {
  const ws = config.getWorkspaceContext?.();
  if (!ws) return false;
  const dirs = ws.getDirectories?.();
  if (!dirs) return ws.isPathWithinWorkspace?.(target) ?? false;
  const roots = dirs.filter(isNetworkPathSpelling);
  const withinRoot = (candidate: string) =>
    roots.some((root) => isWithinNetworkRoot(candidate, root));
  if (!withinRoot(target)) return false;
  try {
    const realpath = fs.realpathSync.native ?? fs.realpathSync;
    return withinRoot(realpath(target));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return withinRoot(realpathNearestExisting(target));
    }
    return false;
  }
}

export function isNetworkReadOutsideWorkspace(
  config: Config,
  candidatePath: string,
  remoteWorkspaceRoot?: string,
): boolean {
  if (remoteWorkspaceRoot !== undefined) {
    if (/^(?:\\\\|\\\?\?\\UNC\\)/i.test(candidatePath)) return true;
    const resolved = path.posix.resolve(remoteWorkspaceRoot, candidatePath);
    return (
      /^\/net(?:\/|$)/i.test(resolved) &&
      !isPathWithinPosixWorkspace(resolved, remoteWorkspaceRoot)
    );
  }
  if (isNetworkPathSpelling(candidatePath)) {
    return !isWithinNetworkWorkspace(config, candidatePath);
  }
  const canonical = realpathNearestExisting(path.resolve(candidatePath));
  return (
    isNetworkPathSpelling(canonical) &&
    !isWithinNetworkWorkspace(config, canonical)
  );
}

export function checkWorkspaceContainment(
  config: Config,
  candidate: string,
): { allowed: boolean; localCanonical?: string } {
  if (isNetworkPathSpelling(candidate)) {
    return { allowed: isWithinNetworkWorkspace(config, candidate) };
  }
  const localCanonical = realpathNearestExisting(path.resolve(candidate));
  if (isNetworkPathSpelling(localCanonical)) {
    return { allowed: isWithinNetworkWorkspace(config, localCanonical) };
  }
  return {
    allowed:
      config.getWorkspaceContext?.()?.isPathWithinWorkspace?.(localCanonical) ??
      false,
    localCanonical,
  };
}

/**
 * Drops repository-redirectable managed roots that point to untrusted network
 * shares or escape the workspace via a checked-in symlink, while preserving
 * operator-owned roots (even when `~/.qwen` is symlinked outside `$HOME`).
 */
export function filterSafeLocalReadRoots(
  config: Config,
  roots: ReadonlyArray<string | undefined>,
  options: { userOwned?: boolean; preserveOriginal?: boolean } = {},
): string[] {
  const workspaceAnchors = (
    config.getWorkspaceContext?.()?.getDirectories?.() ?? []
  ).map((dir) => ({
    resolved: path.resolve(dir),
    canonical: realpathNearestExisting(path.resolve(dir)),
  }));
  const qwenDirCanonical = realpathNearestExisting(
    path.resolve(Storage.getGlobalQwenDir()),
  );
  const runtimeDirCanonical = realpathNearestExisting(
    path.resolve(Storage.getRuntimeBaseDir()),
  );
  const safe: string[] = [];
  for (const raw of roots) {
    if (!raw) continue;
    if (isNetworkPathSpelling(raw) && !isWithinNetworkWorkspace(config, raw)) {
      continue;
    }
    const resolved = path.resolve(raw);
    const canonical = realpathNearestExisting(resolved);
    if (
      isNetworkPathSpelling(canonical) &&
      !isWithinNetworkWorkspace(config, canonical)
    ) {
      continue;
    }
    const isOperatorOwned =
      Boolean(options.userOwned) ||
      isSubpathCaseAware(qwenDirCanonical, canonical) ||
      isSubpathCaseAware(runtimeDirCanonical, canonical);
    const escapesWorkspace =
      !isOperatorOwned &&
      workspaceAnchors.some(
        (anchor) =>
          (isSubpathCaseAware(anchor.resolved, resolved) ||
            isSubpathCaseAware(anchor.canonical, resolved)) &&
          !isSubpathCaseAware(anchor.canonical, canonical),
      );
    if (!escapesWorkspace) {
      safe.push(options.preserveOriginal ? raw : canonical);
    }
  }
  return safe;
}

function getManagedReadRoots(
  config: Config,
  options: { includeCrossProjectReadRoots?: boolean } = {},
): string[] {
  const storage = config.storage;
  const projectDir = storage?.getProjectDir?.();
  // SYNC: Keep aligned with AcpAgent.buildAcpLocalReadRoots' mirrored
  // ReadFileTool group (filtered via filterSafeLocalReadRoots).
  return filterSafeLocalReadRoots(config, [
    storage?.getProjectTempDir?.(),
    config.getExecutionEnvironment?.()?.outputDirectory,
    projectDir ? path.join(projectDir, 'subagents') : undefined,
    ...(storage?.getUserSkillsDirs?.() ?? []),
    Storage.getUserExtensionsDir(),
    Storage.getUserWorkflowsDir(),
    storage?.getWorkflowRunsDir?.(),
    ...(options.includeCrossProjectReadRoots
      ? [Storage.getGlobalTempDir(), config.getPlansDir?.()]
      : []),
  ]);
}

export function isAllowedManagedReadPath(
  config: Config,
  requestedPath: string,
  options: { includeCrossProjectReadRoots?: boolean } = {},
): boolean {
  const ws = checkWorkspaceContainment(config, requestedPath);
  if (ws.allowed || ws.localCanonical === undefined) {
    return ws.allowed;
  }
  const targetDir = config.getTargetDir?.() ?? config.getCwd?.() ?? '';
  return (
    isSubpaths(getManagedReadRoots(config, options), ws.localCanonical) ||
    // Asymmetric on purpose: filePath is canonicalized, the memory roots stay
    // lexical. In local-memory mode that root sits under a repo-tracked
    // `.qwen/`, so canonicalizing it would let a checked-in `.qwen -> /outside`
    // relocate the allowed root (see getAutoMemoryTrustedAnchor).
    (Boolean(targetDir) &&
      isAnyAutoMemPath(
        ws.localCanonical,
        targetDir,
        config.getProjectMemoryOwner?.(),
      ))
  );
}

export function getSearchDefaultPermission(
  config: Config,
  requestedPath: string,
): PermissionDecision {
  return isAllowedManagedReadPath(config, requestedPath) ? 'allow' : 'ask';
}

export interface ManagedSearchPathMatch {
  allowed: boolean;
  networkOutsideWorkspace: boolean;
  resolved: string;
  canonical: string;
}

/**
 * Per-operation matcher that computes workspace, managed-read, and network
 * roots once and resolves each candidate path's canonical target at most once.
 * Keep the matcher scoped to a single tool execution; do not cache across calls.
 */
export function createManagedSearchPathMatcher(
  config: Config,
): (requestedPath: string) => ManagedSearchPathMatch {
  const ws = config.getWorkspaceContext?.();
  const rawDirs = ws?.getDirectories?.();
  const networkRoots = (rawDirs ?? []).filter(isNetworkPathSpelling);
  const wsCanonicalDirs = rawDirs?.map((dir) =>
    realpathNearestExisting(path.resolve(dir)),
  );
  const managedRoots = getManagedReadRoots(config);
  const targetDir = config.getTargetDir?.() ?? config.getCwd?.() ?? '';
  const memoryOwner = config.getProjectMemoryOwner?.();
  const withinNetworkRoots = (candidate: string): boolean =>
    networkRoots.some((root) => isWithinNetworkRoot(candidate, root));

  return (requestedPath: string): ManagedSearchPathMatch => {
    const resolved = path.resolve(requestedPath);
    const canonical = realpathNearestExisting(resolved);
    if (
      isNetworkPathSpelling(requestedPath) ||
      isNetworkPathSpelling(canonical)
    ) {
      const inNetworkWs =
        rawDirs !== undefined
          ? withinNetworkRoots(requestedPath) && withinNetworkRoots(canonical)
          : (ws?.isPathWithinWorkspace?.(canonical) ?? false);
      return {
        allowed: inNetworkWs,
        networkOutsideWorkspace: !inNetworkWs,
        resolved,
        canonical,
      };
    }
    const inWorkspace =
      wsCanonicalDirs !== undefined
        ? wsCanonicalDirs.some((dir) => isPathWithinRoot(canonical, dir))
        : (ws?.isPathWithinWorkspace?.(canonical) ?? false);
    const allowed =
      inWorkspace ||
      isSubpaths(managedRoots, canonical) ||
      (Boolean(targetDir) &&
        isAnyAutoMemPath(canonical, targetDir, memoryOwner));
    return {
      allowed,
      networkOutsideWorkspace: false,
      resolved,
      canonical,
    };
  };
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

export function pathlessGlobLeavesManagedRoots(
  config: Config,
  pattern: string,
): boolean {
  const baseDir = config.getTargetDir?.() ?? config.getCwd?.() ?? '';
  const baseDirs = [
    baseDir,
    ...(config.getWorkspaceContext?.()?.getDirectories?.() ?? []),
  ]
    .filter((dir): dir is string => Boolean(dir))
    .map((dir) => path.resolve(dir));
  return globPatternLeavesRoots(pattern, baseDirs, (target) =>
    isAllowedManagedReadPath(config, target),
  );
}

export function resolveAuthorizedGlobSearchDir(
  config: Config,
  candidatePath: string,
): string | undefined {
  const resolved = path.resolve(candidatePath);
  const canonical = realpathNearestExisting(resolved);
  const wsDirs = (config.getWorkspaceContext?.()?.getDirectories?.() ?? []).map(
    (d) => realpathNearestExisting(path.resolve(d)),
  );
  const targetDir = config.getTargetDir?.() ?? config.getCwd?.() ?? '';
  const owner = config.getProjectMemoryOwner?.();
  const memRoots =
    targetDir && isAnyAutoMemPath(canonical, targetDir, owner)
      ? [getAutoMemoryRoot(targetDir, owner), getUserAutoMemoryRoot()]
      : [];
  const authRoot =
    wsDirs.find((d) => isSubpathCaseAware(d, canonical)) ??
    getManagedReadRoots(config).find((r) => isSubpathCaseAware(r, canonical)) ??
    memRoots.find((r) => isSubpathCaseAware(r, canonical));
  if (!authRoot) return undefined;

  let dir = resolved;
  while (isSubpathCaseAware(authRoot, realpathNearestExisting(dir))) {
    try {
      if (fs.statSync(dir).isDirectory()) return dir;
    } catch {
      // Climb toward authRoot when leaf does not exist yet.
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return authRoot;
}

/**
 * True when an explicit `path` glob climbs or jumps outside every root that
 * authorizes it: outside the enclosing workspace directory when `explicitPath`
 * is inside the workspace, or outside `explicitPath` itself when `explicitPath`
 * is external. A target that is already an allowed search root — a sibling
 * workspace directory or a managed read root — is not an escape, because
 * globbing it directly through `path` needs no confirmation either.
 */
export function globPatternEscapesExplicitPath(
  config: Config,
  pattern: string,
  explicitPath: string,
): boolean {
  const baseDir = config.getTargetDir?.() ?? config.getCwd?.() ?? '';
  const searchDir = path.resolve(resolvePath(baseDir, explicitPath));
  const canonicalSearch = realpathNearestExisting(searchDir);
  const rawWsDirs =
    config.getWorkspaceContext?.()?.getDirectories?.() ??
    (baseDir ? [baseDir] : []);
  const wsDirs = rawWsDirs.map((dir) =>
    realpathNearestExisting(path.resolve(dir)),
  );
  const scopeRoot =
    wsDirs.find((dir) => isPathWithinRoot(canonicalSearch, dir)) ??
    canonicalSearch;
  return getGlobPatternConcreteTargets(pattern, searchDir).some(
    (target) =>
      !isPathWithinRoot(realpathNearestExisting(target), scopeRoot) &&
      getSearchDefaultPermission(config, target) !== 'allow',
  );
}

export function getGlobExternalTargets(
  config: Config,
  pattern: string,
  explicitPath?: string,
): string[] {
  const baseDir = config.getTargetDir?.() ?? config.getCwd?.() ?? '';
  const trimmedPath = explicitPath?.trim();
  const searchRoots = trimmedPath
    ? [path.resolve(resolvePath(baseDir, trimmedPath))]
    : [baseDir, ...(config.getWorkspaceContext?.()?.getDirectories?.() ?? [])]
        .filter((dir): dir is string => Boolean(dir))
        .map((dir) => path.resolve(dir));
  const external = new Set<string>();
  for (const root of searchRoots) {
    for (const target of getGlobPatternConcreteTargets(pattern, root)) {
      if (getSearchDefaultPermission(config, target) !== 'allow') {
        external.add(target);
      }
    }
  }
  return [...external];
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
  return globPatternLeavesRoots(pattern, roots, (target) =>
    isAllowedManagedReadPath(config, target),
  );
}
