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
  isSubpaths,
  realpathNearestExisting,
  resolvePath,
} from '../utils/paths.js';
import { globPatternLeavesRoots } from './glob-native.js';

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
  return globPatternLeavesRoots(pattern, roots);
}

export function getFileReadDefaultPermission(
  config: Config,
  requestedPath: string,
): PermissionDecision {
  const ws = checkWorkspaceContainment(config, requestedPath);
  if (ws.allowed || ws.localCanonical === undefined) {
    return ws.allowed ? 'allow' : 'ask';
  }
  const filePath = ws.localCanonical;

  const allowedRoots = [
    config.storage.getProjectTempDir(),
    path.join(config.storage.getProjectDir(), 'subagents'),
    Storage.getGlobalTempDir(),
    ...config.storage.getUserSkillsDirs(),
    Storage.getUserExtensionsDir(),
    config.getPlansDir(),
    Storage.getUserWorkflowsDir(),
    config.storage.getWorkflowRunsDir(),
  ].map(realpathNearestExisting);

  if (
    isSubpaths(allowedRoots, filePath) ||
    isAnyAutoMemPath(
      filePath,
      config.getTargetDir?.() ?? config.getCwd?.() ?? '',
      config.getProjectMemoryOwner?.(),
    )
  ) {
    return 'allow';
  }
  return 'ask';
}
