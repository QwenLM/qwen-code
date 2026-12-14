/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { createDebugLogger } from './debugLogger.js';
import { getErrnoCode } from './errors.js';

const debugLogger = createDebugLogger('TOOL_RESULT_CLEANUP');
const PROJECT_TEMP_HASH_RE = /^[0-9a-f]{64}$/;

export interface CleanupResult {
  filesDeleted: number;
  bytesFreed: number;
  dirsRemoved: number;
  errors: number;
}

async function safeRealpath(targetPath: string): Promise<string | undefined> {
  try {
    return await fs.realpath(targetPath);
  } catch {
    return undefined;
  }
}

async function verifyNoSymlinkAncestors(
  managedRoot: string,
  realManagedRoot: string | undefined,
  targetDir: string,
): Promise<'ok' | 'missing' | 'unsafe' | 'error'> {
  const rel = path.relative(managedRoot, targetDir);
  if (
    !rel ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    return 'unsafe';
  }

  let cur = managedRoot;
  for (const segment of rel.split(path.sep)) {
    cur = path.join(cur, segment);
    let st;
    try {
      st = await fs.lstat(cur);
    } catch (error) {
      return getErrnoCode(error) === 'ENOENT' ? 'missing' : 'error';
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return 'unsafe';
    }
  }

  if (realManagedRoot) {
    const realParent = await safeRealpath(path.dirname(targetDir));
    if (!realParent) {
      return 'missing';
    }
    const parentRel = path.relative(realManagedRoot, realParent);
    if (
      parentRel === '..' ||
      parentRel.startsWith(`..${path.sep}`) ||
      path.isAbsolute(parentRel)
    ) {
      return 'unsafe';
    }
  }

  return 'ok';
}

export async function cleanupOldToolResults(
  globalTempDir: string,
  maxAgeMs: number,
): Promise<CleanupResult> {
  const result: CleanupResult = {
    filesDeleted: 0,
    bytesFreed: 0,
    dirsRemoved: 0,
    errors: 0,
  };

  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
    return result;
  }

  const resolvedTempDir = path.resolve(globalTempDir);
  let projectDirs: string[];
  try {
    projectDirs = await fs.readdir(resolvedTempDir);
  } catch (error) {
    debugLogger.debug(`Cannot read globalTempDir ${resolvedTempDir}:`, error);
    return result;
  }

  const realTempDir = await safeRealpath(resolvedTempDir);
  const now = Date.now();

  for (const projectHash of projectDirs) {
    const projectDir = path.join(resolvedTempDir, projectHash);

    let projectStat;
    try {
      projectStat = await fs.lstat(projectDir);
    } catch (error) {
      if (getErrnoCode(error) === 'ENOENT') continue;
      debugLogger.debug(`Cannot stat ${projectDir}:`, error);
      result.errors++;
      continue;
    }
    if (!projectStat.isDirectory()) continue;

    const toolResultsDir = path.join(projectDir, 'tool-results');
    let toolResultsStat;
    try {
      toolResultsStat = await fs.lstat(toolResultsDir);
    } catch (error) {
      if (getErrnoCode(error) !== 'ENOENT') {
        debugLogger.debug(`Cannot stat ${toolResultsDir}:`, error);
        result.errors++;
      }
    }

    const projectDirWasOld = now - projectStat.mtimeMs >= maxAgeMs;
    const toolResultsIsRealDir =
      toolResultsStat !== undefined &&
      !toolResultsStat.isSymbolicLink() &&
      toolResultsStat.isDirectory();
    const toolResultsWasOld =
      toolResultsStat !== undefined &&
      toolResultsIsRealDir &&
      now - toolResultsStat.mtimeMs >= maxAgeMs;

    if (toolResultsIsRealDir) {
      await cleanupDirectory(toolResultsDir, now, maxAgeMs, result);
    }
    await cleanupLegacyOutputFiles(projectDir, now, maxAgeMs, result);

    if (!PROJECT_TEMP_HASH_RE.test(projectHash)) {
      continue;
    }

    if (toolResultsIsRealDir && toolResultsWasOld) {
      await tryRemoveEmptyDir(
        resolvedTempDir,
        realTempDir,
        toolResultsDir,
        result,
      );
    }

    if (projectDirWasOld) {
      if (
        await tryRemoveEmptyDir(
          resolvedTempDir,
          realTempDir,
          projectDir,
          result,
        )
      ) {
        result.dirsRemoved++;
      }
    }
  }

  if (result.filesDeleted > 0 || result.dirsRemoved > 0) {
    debugLogger.debug(
      `Cleaned up ${result.filesDeleted} tool result files (${result.bytesFreed} bytes freed) and ${result.dirsRemoved} empty temp directories`,
    );
  }
  if (result.errors > 0) {
    debugLogger.warn(`${result.errors} errors during tool result cleanup`);
  }

  return result;
}

async function tryRemoveEmptyDir(
  managedRoot: string,
  realManagedRoot: string | undefined,
  dir: string,
  result: CleanupResult,
): Promise<boolean> {
  const check = await verifyNoSymlinkAncestors(
    managedRoot,
    realManagedRoot,
    dir,
  );
  if (check === 'unsafe' || check === 'missing') {
    return false;
  }
  if (check === 'error') {
    result.errors++;
    return false;
  }

  try {
    await fs.rmdir(dir);
    return true;
  } catch (error) {
    const code = getErrnoCode(error);
    if (
      code === 'ENOENT' ||
      code === 'ENOTEMPTY' ||
      code === 'EEXIST' ||
      code === 'EBUSY'
    ) {
      return false;
    }
    debugLogger.debug(`Failed to remove empty directory ${dir}:`, error);
    result.errors++;
    return false;
  }
}

async function cleanupDirectory(
  dir: string,
  now: number,
  maxAgeMs: number,
  result: CleanupResult,
): Promise<void> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (error) {
    debugLogger.debug(`Cannot read directory ${dir}:`, error);
    return;
  }

  for (const entry of entries) {
    await tryDeleteIfOld(path.join(dir, entry), now, maxAgeMs, result);
  }
}

async function cleanupLegacyOutputFiles(
  dir: string,
  now: number,
  maxAgeMs: number,
  result: CleanupResult,
): Promise<void> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (error) {
    debugLogger.debug(`Cannot read directory ${dir}:`, error);
    return;
  }

  for (const entry of entries) {
    if (!entry.endsWith('.output')) continue;
    await tryDeleteIfOld(path.join(dir, entry), now, maxAgeMs, result);
  }
}

async function tryDeleteIfOld(
  filePath: string,
  now: number,
  maxAgeMs: number,
  result: CleanupResult,
): Promise<void> {
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile()) return;
    if (now - stat.mtimeMs < maxAgeMs) return;

    await fs.unlink(filePath);
    result.filesDeleted++;
    result.bytesFreed += stat.size;
  } catch (error) {
    if (getErrnoCode(error) === 'ENOENT') {
      return;
    }
    debugLogger.debug(`Failed to clean up ${filePath}:`, error);
    result.errors++;
  }
}
