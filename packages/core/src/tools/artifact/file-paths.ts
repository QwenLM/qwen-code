/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync } from 'node:fs';
import path from 'node:path';
import { isNodeError } from '../../utils/errors.js';
import {
  isRedirectorRoutedPath,
  isSubpath,
  pathHasRedirectorHop,
  tryRealpath,
} from '../../utils/paths.js';
import {
  resolveBoundWorkspaceRoot,
  toCanonicalWorkspaceArtifactPath,
} from '../../utils/workspace-artifact-path.js';

export function isForeignWindowsAbsolute(value: string): boolean {
  if (process.platform === 'win32') {
    return false;
  }
  return /^[A-Za-z]:/.test(value) || value.startsWith('\\');
}

export function isAbsoluteWorkspaceInput(value: string): boolean {
  return (
    path.isAbsolute(value) ||
    (process.platform === 'win32' && path.win32.isAbsolute(value))
  );
}

export function resolveWorkspaceArtifactInputPath(
  locator: string,
  cwd: string,
  preservePosixBackslash: boolean,
): string {
  if (isAbsoluteWorkspaceInput(locator)) return path.resolve(locator);
  const relative =
    preservePosixBackslash && process.platform !== 'win32'
      ? locator
      : locator.replace(/\\/g, '/');
  return path.resolve(cwd, relative);
}

/**
 * Compare absolute locators against a realpath'd workspace root. `path.resolve`
 * alone keeps macOS `/var` vs `/private/var` (and similar symlink roots) in
 * different namespaces and false-rejects files that are inside the workspace.
 * Returns undefined when neither the path nor its parent can be realpath'd, so
 * callers do not mix namespaces and call a missing-but-inside path "outside".
 */
export function tryResolveForContainment(
  absolutePath: string,
  requireLocalVolume = false,
): string | undefined {
  const resolved = path.resolve(absolutePath);
  if (pathHasRedirectorHop(resolved, requireLocalVolume)) {
    return undefined;
  }
  try {
    return realpathSync(resolved);
  } catch {
    try {
      const parent = path.dirname(resolved);
      if (pathHasRedirectorHop(parent, requireLocalVolume)) {
        return undefined;
      }
      return path.join(realpathSync(parent), path.basename(resolved));
    } catch {
      return undefined;
    }
  }
}

export function getArtifactFilePathsForMatching(
  filePath: string,
  targetDir: string,
): readonly string[] | undefined {
  if (!path.isAbsolute(filePath)) return [filePath];
  const absolute = path.resolve(filePath);
  const paths = [filePath, absolute, path.relative(targetDir, absolute)];
  const source = process.platform === 'win32' ? absolute : filePath;
  if (pathHasRedirectorHop(source, true)) return undefined;
  const local = tryRealpath(source);
  if (local !== undefined) {
    const localDir = tryResolveForContainment(targetDir, true) ?? targetDir;
    paths.push(local, path.relative(localDir, local));
  }
  return [
    ...new Set(
      paths.flatMap((value) => [value, value.split(path.sep).join('/')]),
    ),
  ];
}

export function getRecordArtifactPathsForMatching(
  rawPath: string,
  targetDir: string,
  worktreeRoot?: string,
): readonly string[] | undefined {
  const workspacePath = rawPath.trim();
  if (!workspacePath) return [];
  const localOnly = true;
  const cwd =
    tryResolveForContainment(targetDir, localOnly) ?? path.resolve(targetDir);
  const boundRoot = resolveBoundWorkspaceRoot(
    cwd,
    worktreeRoot,
    undefined,
    localOnly,
  );
  const root = tryResolveForContainment(boundRoot, localOnly) ?? boundRoot;
  const paths = [workspacePath];
  const includePath = (candidate: string): boolean | undefined => {
    if (pathHasRedirectorHop(candidate, localOnly)) return undefined;
    const relative = path.relative(cwd, candidate);
    paths.push(candidate, relative);
    if (isSubpath(cwd, candidate))
      paths.push(path.resolve(targetDir, relative));
    try {
      const resolved = realpathSync(candidate);
      if (isSubpath(root, resolved)) {
        paths.push(resolved, path.relative(cwd, resolved));
        const recorded = toCanonicalWorkspaceArtifactPath(
          resolved,
          cwd,
          worktreeRoot,
          undefined,
          localOnly,
        );
        if (recorded) paths.push(recorded);
      }
      return false;
    } catch (error) {
      return (
        isNodeError(error) &&
        (error.code === 'ENOENT' || error.code === 'ENOTDIR')
      );
    }
  };

  if (isRedirectorRoutedPath(workspacePath)) return undefined;
  if (isForeignWindowsAbsolute(workspacePath)) return paths;
  const first = resolveWorkspaceArtifactInputPath(workspacePath, cwd, true);
  const shouldTryFallback = includePath(first);
  if (shouldTryFallback === undefined) return undefined;
  if (
    shouldTryFallback &&
    process.platform !== 'win32' &&
    workspacePath.includes('\\')
  ) {
    const fallback = resolveWorkspaceArtifactInputPath(
      workspacePath,
      cwd,
      false,
    );
    if (fallback !== first && includePath(fallback) === undefined)
      return undefined;
  }
  return [
    ...new Set(
      paths.flatMap((value) => [value, value.split(path.sep).join('/')]),
    ),
  ];
}
