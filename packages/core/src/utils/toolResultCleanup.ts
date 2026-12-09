/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createDebugLogger } from './debugLogger.js';

const debugLogger = createDebugLogger('TOOL_RESULT_CLEANUP');
const PROJECT_TEMP_HASH_RE = /^[0-9a-f]{64}$/;

export interface CleanupResult {
  filesDeleted: number;
  bytesFreed: number;
  dirsRemoved: number;
  errors: number;
}

export interface CleanupToolResultsOptions {
  /** Project temp directory path to keep from empty-directory removal. */
  excludeProjectTempDir?: string;
  /** Injectable current timestamp (ms since epoch) for deterministic tests. */
  now?: number;
}

function getErrnoCode(error: unknown): string | undefined {
  return error && typeof error === 'object' && 'code' in error
    ? String((error as NodeJS.ErrnoException).code)
    : undefined;
}

function normalizePathKey(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' || process.platform === 'darwin'
    ? resolved.toLowerCase()
    : resolved;
}

async function safeRealpath(targetPath: string): Promise<string | undefined> {
  try {
    return await fs.realpath(targetPath);
  } catch {
    return undefined;
  }
}

export async function cleanupOldToolResults(
  globalTempDir: string,
  maxAgeMs: number,
  options: CleanupToolResultsOptions = {},
): Promise<CleanupResult> {
  const result: CleanupResult = {
    filesDeleted: 0,
    bytesFreed: 0,
    dirsRemoved: 0,
    errors: 0,
  };

  const now = options.now ?? Date.now();
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0 || !Number.isFinite(now)) {
    return result;
  }

  let projectDirs: string[];
  try {
    projectDirs = await fs.readdir(globalTempDir);
  } catch (error) {
    debugLogger.debug(`Cannot read globalTempDir ${globalTempDir}:`, error);
    return result;
  }

  const excludedKeys = new Set<string>();
  if (options.excludeProjectTempDir) {
    excludedKeys.add(normalizePathKey(options.excludeProjectTempDir));
    const realExcluded = await safeRealpath(options.excludeProjectTempDir);
    if (realExcluded) {
      excludedKeys.add(normalizePathKey(realExcluded));
    }
  }

  for (const projectHash of projectDirs) {
    const projectDir = path.join(globalTempDir, projectHash);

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

    let excluded = excludedKeys.has(normalizePathKey(projectDir));
    if (!excluded && excludedKeys.size > 0) {
      const realProjectDir = await safeRealpath(projectDir);
      if (
        realProjectDir &&
        excludedKeys.has(normalizePathKey(realProjectDir))
      ) {
        excluded = true;
      }
    }
    if (excluded) continue;

    if (toolResultsIsRealDir && toolResultsWasOld) {
      await tryRemoveEmptyDir(toolResultsDir, result);
    }

    if (projectDirWasOld) {
      if (await tryRemoveEmptyDir(projectDir, result)) {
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
  dir: string,
  result: CleanupResult,
): Promise<boolean> {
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
