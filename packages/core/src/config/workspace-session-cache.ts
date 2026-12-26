/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ExtensionManager } from '../extension/extensionManager.js';
import type { ExtensionManagerCacheSnapshot } from '../extension/workspace-extension-cache.js';
import {
  AUTO_MEMORY_EXTRACT_CURSOR_FILENAME,
  AUTO_MEMORY_METADATA_FILENAME,
  getAutoMemoryIndexPath,
  getAutoMemoryRoot,
  getLegacyWorkspaceProjectMemoryRoot,
  getUserAutoMemoryIndexPath,
  type ProjectMemoryOwner,
} from '../memory/paths.js';
import { readProjectMemoryCursor } from '../memory/project-commit.js';
import {
  readAutoMemoryIndexWithStats,
  readUserAutoMemoryIndexWithStats,
  type AutoMemoryIndexRead,
  type LegacyProjectMemoryNoticeSlot,
} from '../memory/store.js';
import type { SkillWatcherAcquirer } from '../skills/shared-skill-watcher.js';

export interface WorkspaceSessionCacheKeyDimensions {
  readonly cwd: string;
  readonly safeMode: boolean;
  readonly bareMode: boolean;
  readonly runtimeBaseDir: string;
  readonly isTrustedFolder: boolean;
}

export interface WorkspaceAutoMemoryIndexSnapshot {
  readonly watchedStamps: ReadonlyArray<readonly [string, string]>;
  readonly read: AutoMemoryIndexRead;
}

export interface WorkspaceSessionCache {
  getExtensionSnapshot(
    dimensions: WorkspaceSessionCacheKeyDimensions,
  ): ExtensionManagerCacheSnapshot | undefined;
  setExtensionSnapshot(
    dimensions: WorkspaceSessionCacheKeyDimensions,
    snapshot: ExtensionManagerCacheSnapshot,
  ): void;
  getAutoMemoryIndexSnapshot?(
    key: string,
  ): WorkspaceAutoMemoryIndexSnapshot | undefined;
  setAutoMemoryIndexSnapshot?(
    key: string,
    snapshot: WorkspaceAutoMemoryIndexSnapshot,
  ): void;
  getCompiledStaticMcpToolSchemas?(
    extensionName: string,
    serverName: string,
  ): ReadonlyArray<Record<string, unknown>> | undefined;
  acquireSkillWatcher?: SkillWatcherAcquirer;
}

function statAutoMemoryPath(targetPath: string): string | undefined {
  try {
    const st = fs.statSync(targetPath, { bigint: true });
    if (typeof st.ctimeNs !== 'bigint') {
      return undefined;
    }
    return `${st.isDirectory() ? 'd' : 'f'}:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return 'missing';
    }
    return undefined;
  }
}

export function collectAutoMemoryPathStamps(
  targetPaths: readonly string[],
): Array<[string, string]> | null {
  const stamps: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const targetPath of targetPaths) {
    const resolved = path.resolve(targetPath);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const stamp = statAutoMemoryPath(resolved);
    if (stamp === undefined) return null;
    stamps.push([resolved, stamp]);
  }
  return stamps;
}

export function verifyAutoMemoryPathStamps(
  stamps: ReadonlyArray<readonly [string, string]>,
): boolean {
  for (const [targetPath, expected] of stamps) {
    if (statAutoMemoryPath(targetPath) !== expected) {
      return false;
    }
  }
  return true;
}

function sameAutoMemoryStamps(
  before: Array<[string, string]> | null,
  after: Array<[string, string]> | null,
): boolean {
  if (!before || !after || before.length !== after.length) return false;
  return before.every(
    ([target, stamp], index) =>
      target === after[index]?.[0] && stamp === after[index]?.[1],
  );
}

async function isProjectIndexRebuildPending(
  memoryRoot: string,
  owner: ProjectMemoryOwner,
): Promise<boolean> {
  try {
    const cursor = await readProjectMemoryCursor(memoryRoot, owner);
    return cursor?.projectIndexRebuildPending === true;
  } catch {
    return true;
  }
}

export async function initializeExtensionsWithWorkspaceCache(params: {
  extensionManager: ExtensionManager;
  workspaceSessionCache: WorkspaceSessionCache | undefined;
  dimensions: WorkspaceSessionCacheKeyDimensions;
}): Promise<void> {
  const { extensionManager, workspaceSessionCache, dimensions } = params;
  const cachedExtensions =
    workspaceSessionCache?.getExtensionSnapshot(dimensions);
  const hydrated =
    cachedExtensions !== undefined &&
    extensionManager.hydrateFromCacheSnapshot(cachedExtensions);
  if (hydrated) {
    return;
  }
  await extensionManager.refreshCache({
    capturePreLoadStamps: workspaceSessionCache !== undefined,
  });
  if (workspaceSessionCache) {
    const exported = extensionManager.exportCacheSnapshot();
    if (exported) {
      workspaceSessionCache.setExtensionSnapshot(dimensions, exported);
    }
  }
}

export interface CachedAutoMemoryIndexReadsResult {
  readonly projectIndexPath: string;
  readonly userIndexPath: string;
  readonly managedAutoMemoryIndexRead: AutoMemoryIndexRead | null;
  readonly userAutoMemoryIndexRead: AutoMemoryIndexRead | null;
}

export async function readAutoMemoryIndicesWithWorkspaceCache(params: {
  projectRoot: string;
  owner: ProjectMemoryOwner;
  runtimeBaseDir: string;
  loadReason: string;
  legacyNotice: LegacyProjectMemoryNoticeSlot;
  workspaceSessionCache: WorkspaceSessionCache | undefined;
  onProjectReadError: (error: unknown) => void;
}): Promise<CachedAutoMemoryIndexReadsResult> {
  const {
    projectRoot,
    owner,
    runtimeBaseDir,
    loadReason,
    legacyNotice,
    workspaceSessionCache,
    onProjectReadError,
  } = params;
  const projectIndexPath = getAutoMemoryIndexPath(projectRoot, owner);
  const projectMemoryRoot = getAutoMemoryRoot(projectRoot, owner);
  const userIndexPath = getUserAutoMemoryIndexPath();
  const autoMemoryCache =
    loadReason === 'session_start' && legacyNotice.warnings.length === 0
      ? workspaceSessionCache
      : undefined;
  const projectMemoryCacheKey = `project|${path.resolve(projectIndexPath)}|${runtimeBaseDir}|${process.env['QWEN_CODE_MEMORY_LOCAL'] ?? ''}`;
  const userMemoryCacheKey = `user|${path.resolve(userIndexPath)}`;

  const cachedProjectRead = autoMemoryCache?.getAutoMemoryIndexSnapshot?.(
    projectMemoryCacheKey,
  );
  const validProjectRead =
    cachedProjectRead &&
    verifyAutoMemoryPathStamps(cachedProjectRead.watchedStamps)
      ? cachedProjectRead.read
      : undefined;
  const cachedUserRead =
    autoMemoryCache?.getAutoMemoryIndexSnapshot?.(userMemoryCacheKey);
  const validUserRead =
    cachedUserRead && verifyAutoMemoryPathStamps(cachedUserRead.watchedStamps)
      ? cachedUserRead.read
      : undefined;

  const metaPath = path.join(
    path.dirname(projectMemoryRoot),
    AUTO_MEMORY_METADATA_FILENAME,
  );
  const cursorPath = path.join(
    path.dirname(projectMemoryRoot),
    AUTO_MEMORY_EXTRACT_CURSOR_FILENAME,
  );
  const legacyRoot =
    process.env['QWEN_CODE_MEMORY_LOCAL'] === '1'
      ? null
      : getLegacyWorkspaceProjectMemoryRoot(
          owner.cwd ?? projectRoot,
          owner.memoryBaseDir,
        );
  const projectPaths = [
    projectIndexPath,
    projectMemoryRoot,
    metaPath,
    cursorPath,
    ...(legacyRoot ? [legacyRoot] : []),
  ];
  const userPaths = [userIndexPath, path.dirname(userIndexPath)];
  const canPublish = Boolean(autoMemoryCache?.setAutoMemoryIndexSnapshot);
  // Stamp before reading: a file replaced while the read is in flight must not
  // be published under the replacement's stamp.
  const projectStampsBefore =
    canPublish && validProjectRead === undefined
      ? collectAutoMemoryPathStamps(projectPaths)
      : null;
  const userStampsBefore =
    canPublish && validUserRead === undefined
      ? collectAutoMemoryPathStamps(userPaths)
      : null;

  const [managedAutoMemoryIndexRead, userAutoMemoryIndexRead] =
    await Promise.all([
      validProjectRead !== undefined
        ? Promise.resolve(validProjectRead)
        : readAutoMemoryIndexWithStats(projectRoot, owner, legacyNotice).catch(
            (error) => {
              onProjectReadError(error);
              return null;
            },
          ),
      validUserRead !== undefined
        ? Promise.resolve(validUserRead)
        : readUserAutoMemoryIndexWithStats().catch(() => null),
    ]);

  if (
    autoMemoryCache?.setAutoMemoryIndexSnapshot &&
    validProjectRead === undefined &&
    managedAutoMemoryIndexRead !== null &&
    legacyNotice.warnings.length === 0
  ) {
    const projectStamps = collectAutoMemoryPathStamps(projectPaths);
    const stampByPath = projectStamps
      ? new Map(projectStamps.map(([target, stamp]) => [target, stamp]))
      : undefined;
    const metaStamp = stampByPath?.get(path.resolve(metaPath));
    const legacyRootExists =
      legacyRoot !== null &&
      stampByPath?.get(path.resolve(legacyRoot)) !== 'missing';
    if (
      projectStamps &&
      sameAutoMemoryStamps(projectStampsBefore, projectStamps) &&
      !legacyRootExists &&
      !(await isProjectIndexRebuildPending(projectMemoryRoot, owner)) &&
      (process.env['QWEN_CODE_MEMORY_LOCAL'] === '1' ||
        (metaStamp !== undefined && metaStamp !== 'missing'))
    ) {
      autoMemoryCache.setAutoMemoryIndexSnapshot(projectMemoryCacheKey, {
        watchedStamps: projectStamps,
        read: managedAutoMemoryIndexRead,
      });
    }
  }
  if (
    autoMemoryCache?.setAutoMemoryIndexSnapshot &&
    validUserRead === undefined &&
    userAutoMemoryIndexRead !== null
  ) {
    const userStamps = collectAutoMemoryPathStamps(userPaths);
    if (userStamps && sameAutoMemoryStamps(userStampsBefore, userStamps)) {
      autoMemoryCache.setAutoMemoryIndexSnapshot(userMemoryCacheKey, {
        watchedStamps: userStamps,
        read: userAutoMemoryIndexRead,
      });
    }
  }

  return {
    projectIndexPath,
    userIndexPath,
    managedAutoMemoryIndexRead,
    userAutoMemoryIndexRead,
  };
}
