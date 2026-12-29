/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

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
import { isPathWithinRoot } from '../utils/workspaceContext.js';
import {
  getGlobPatternConcreteTargets,
  globPatternLeavesRoots,
} from './glob-native.js';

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

function isWithinNetworkWorkspace(config: Config, target: string): boolean {
  const ws = config.getWorkspaceContext?.();
  if (!ws) return false;
  const dirs = ws.getDirectories?.();
  if (!dirs) return ws.isPathWithinWorkspace?.(target) ?? false;
  const normalized = path.posix
    .normalize(target.replaceAll('\\', '/'))
    .toLowerCase();
  return dirs.some((dir) => {
    if (!isNetworkPathSpelling(dir)) return false;
    const normDir = path.posix
      .normalize(dir.replaceAll('\\', '/'))
      .replace(/\/+$/, '')
      .toLowerCase();
    return normalized === normDir || normalized.startsWith(`${normDir}/`);
  });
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
  const ws = config.getWorkspaceContext?.();
  const wsDirs = (ws?.getDirectories?.() ?? []).map((dir) => path.resolve(dir));
  const globalQwenCanonical = realpathNearestExisting(
    path.resolve(Storage.getGlobalQwenDir()),
  );
  const safe: string[] = [];
  for (const raw of roots) {
    if (!raw) continue;
    if (isNetworkPathSpelling(raw) && !isWithinNetworkWorkspace(config, raw)) {
      continue;
    }
    const lexical = path.resolve(raw);
    const canonical = realpathNearestExisting(lexical);
    if (
      isNetworkPathSpelling(canonical) &&
      !isWithinNetworkWorkspace(config, canonical)
    ) {
      continue;
    }
    if (
      !options.userOwned &&
      wsDirs.some((dir) => isPathWithinRoot(lexical, dir)) &&
      !(ws?.isPathWithinWorkspace?.(canonical) ?? false) &&
      !isSubpath(globalQwenCanonical, canonical)
    ) {
      continue;
    }
    safe.push(options.preserveOriginal ? raw : canonical);
  }
  return safe;
}

function getManagedReadRoots(config: Config): string[] {
  const outputDirectory = config.getExecutionEnvironment?.()?.outputDirectory;
  const userOwned = filterSafeLocalReadRoots(
    config,
    [
      outputDirectory,
      Storage.getGlobalTempDir(),
      ...(config.storage?.getUserSkillsDirs?.() ?? []),
      Storage.getUserExtensionsDir(),
      Storage.getUserWorkflowsDir(),
    ],
    { userOwned: true },
  );
  const projectScoped = filterSafeLocalReadRoots(config, [
    config.storage?.getProjectTempDir?.(),
    config.storage?.getProjectDir
      ? path.join(config.storage.getProjectDir(), 'subagents')
      : undefined,
    config.getPlansDir?.(),
    config.storage?.getWorkflowRunsDir?.(),
  ]);
  return [...userOwned, ...projectScoped];
}

function isAllowedManagedReadPath(
  config: Config,
  requestedPath: string,
): boolean {
  const ws = checkWorkspaceContainment(config, requestedPath);
  if (ws.allowed || ws.localCanonical === undefined) {
    return ws.allowed;
  }
  const targetDir = config.getTargetDir?.() ?? config.getCwd?.() ?? '';
  return (
    isSubpaths(getManagedReadRoots(config), ws.localCanonical) ||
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

export function getFileReadDefaultPermission(
  config: Config,
  requestedPath: string,
): PermissionDecision {
  return isAllowedManagedReadPath(config, requestedPath) ? 'allow' : 'ask';
}

/**
 * True when an explicit `path` glob climbs or jumps outside its allowed root:
 * outside the enclosing workspace directory when `explicitPath` is inside the
 * workspace, or outside `explicitPath` itself when `explicitPath` is external.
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
    (target) => !isPathWithinRoot(realpathNearestExisting(target), scopeRoot),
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
  return globPatternLeavesRoots(
    pattern,
    roots,
    (prefix) => getSearchDefaultPermission(config, prefix) === 'allow',
  );
}
