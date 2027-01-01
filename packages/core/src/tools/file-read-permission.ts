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
import type { CanRead } from '../permissions/shell-read-scope.js';
import type { PermissionDecision } from '../permissions/types.js';
import {
  isSubpath,
  isSubpaths,
  realpathNearestExisting,
} from '../utils/paths.js';
import { globPatternLeavesRoots } from './glob-native.js';

function isSubpathCaseAware(parent: string, child: string): boolean {
  return process.platform === 'win32' || process.platform === 'darwin'
    ? isSubpath(parent.toLowerCase(), child.toLowerCase())
    : isSubpath(parent, child);
}

function getManagedReadRoots(
  config: Config,
  options: { includeCrossProjectReadRoots?: boolean } = {},
): string[] {
  const storage = config.storage;
  const projectDir = storage?.getProjectDir?.();
  const qwenDirCanonical = realpathNearestExisting(Storage.getGlobalQwenDir());
  const runtimeDirCanonical = realpathNearestExisting(
    Storage.getRuntimeBaseDir(),
  );
  const workspaceAnchors = (
    config.getWorkspaceContext?.()?.getDirectories?.() ?? []
  ).map((dir) => ({
    resolved: path.resolve(dir),
    canonical: realpathNearestExisting(path.resolve(dir)),
  }));

  // SYNC: AcpAgent.buildAcpLocalReadRoots still mirrors the pre-PR ReadFileTool
  // root group (no outputDirectory, no workspace-escape filter); the ACP mirror
  // is reconciled with these roots in #22937.
  const rawRoots = [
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
  ];

  const safeRoots: string[] = [];
  for (const root of rawRoots) {
    if (!root) continue;
    const resolved = path.resolve(root);
    const canonical = realpathNearestExisting(resolved);
    const isOperatorOwned =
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
      safeRoots.push(canonical);
    }
  }
  return safeRoots;
}

export function isAllowedManagedReadPath(
  config: Config,
  requestedPath: string,
  options: { includeCrossProjectReadRoots?: boolean } = {},
): boolean {
  const filePath = realpathNearestExisting(path.resolve(requestedPath));
  const workspaceContext = config.getWorkspaceContext?.();
  if (workspaceContext?.isPathWithinWorkspace?.(filePath)) {
    return true;
  }
  const targetDir = config.getTargetDir?.() ?? config.getCwd?.() ?? '';
  return (
    isSubpaths(getManagedReadRoots(config, options), filePath) ||
    // Asymmetric on purpose: filePath is canonicalized, the memory roots stay
    // lexical. In local-memory mode that root sits under a repo-tracked
    // `.qwen/`, so canonicalizing it would let a checked-in `.qwen -> /outside`
    // relocate the allowed root (see getAutoMemoryTrustedAnchor).
    (Boolean(targetDir) &&
      isAnyAutoMemPath(filePath, targetDir, config.getProjectMemoryOwner?.()))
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

/** Whether `read_file` may read a path without approval. */
export function canReadWithoutApproval(config: Config): CanRead {
  return (filePath, context) =>
    (context !== 'leading-glob' ||
      !config.getPermissionManager?.()?.hasRestrictiveReadRules()) &&
    getFileReadDefaultPermission(config, filePath) === 'allow';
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
