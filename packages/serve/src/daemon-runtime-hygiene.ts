/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, readlink, rm, unlink } from 'node:fs/promises';
import * as path from 'node:path';
import {
  safeRealpath,
  verifyNoSymlinkAncestors,
} from '@qwen-code/qwen-code-core/utils/fs-safety.js';
import {
  isPidAlive as defaultIsPidAlive,
  readPidNamespaceId,
} from '@qwen-code/qwen-code-core/utils/process-liveness.js';
import {
  currentPidNamespace,
  daemonDiscoveryFilePath,
  daemonPidNamespaceMatches,
  isProcessAlive,
  isValidDaemonDiscoveryRecord,
} from './daemon-discovery.js';
import { removeDaemonOccupancyFiles } from './daemon-occupancy.js';

export const DEFAULT_DISCOVERY_MIN_AGE_MS = 60 * 60 * 1000;
export const DEFAULT_CORRUPT_DISCOVERY_MIN_AGE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_LEASE_MIN_AGE_MS = 60 * 60 * 1000;

const DISCOVERY_FILE_RE = /^daemon-\d+\.json$/;
const LEASE_FILE_RE = /^([1-9]\d*)(?:-[0-9a-f]{8})?\.json$/;

export interface RuntimeHygieneSweepResult {
  scanned: number;
  matched: number;
  removed: number;
  skipped: number;
  errors: number;
  completed: boolean;
  removedPaths: string[];
}

function emptyResult(): RuntimeHygieneSweepResult {
  return {
    scanned: 0,
    matched: 0,
    removed: 0,
    skipped: 0,
    errors: 0,
    completed: true,
    removedPaths: [],
  };
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

type RegularFileRead =
  | { status: 'ok'; stat: Stats; content: string }
  | { status: 'missing' }
  | { status: 'unsafe' }
  | { status: 'error' };

async function readRegularFileNoFollow(
  filePath: string,
): Promise<RegularFileRead> {
  let before: Stats;
  try {
    before = await lstat(filePath);
  } catch (error) {
    return {
      status: errnoCode(error) === 'ENOENT' ? 'missing' : 'error',
    };
  }
  if (!before.isFile() || before.isSymbolicLink()) {
    return { status: 'unsafe' };
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) {
      return { status: 'unsafe' };
    }
    const content = await handle.readFile({ encoding: 'utf8' });
    return { status: 'ok', stat, content };
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT') return { status: 'missing' };
    if (code === 'ELOOP') return { status: 'unsafe' };
    return { status: 'error' };
  } finally {
    await handle?.close().catch(() => {});
  }
}

function parseJsonRecord(content: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(content);
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      return undefined;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function runLogDirPid(name: string): number | undefined {
  const match = /-p(\d+)$/.exec(name);
  if (!match?.[1]) return undefined;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff
    ? pid
    : undefined;
}

async function removeRegularFileUnchanged(
  filePath: string,
  expected: Stats,
  result: RuntimeHygieneSweepResult,
  beforeUnlink?: () => void,
): Promise<void> {
  let current: Stats;
  try {
    current = await lstat(filePath);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      result.skipped++;
      return;
    }
    result.errors++;
    return;
  }
  if (
    !current.isFile() ||
    current.isSymbolicLink() ||
    current.dev !== expected.dev ||
    current.ino !== expected.ino
  ) {
    result.skipped++;
    return;
  }
  try {
    if (beforeUnlink) {
      beforeUnlink();
      const latest = await lstat(filePath);
      if (latest.dev !== current.dev || latest.ino !== current.ino) {
        result.skipped++;
        return;
      }
    }
    await unlink(filePath);
    result.removed++;
    result.removedPaths.push(filePath);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') {
      result.skipped++;
      return;
    }
    result.errors++;
  }
}

export interface CleanupStaleDaemonDiscoveryFilesOptions {
  daemonDir: string;
  currentPid?: number;
  minAgeMs?: number;
  corruptMinAgeMs?: number;
  isPidAlive?: (pid: number) => boolean;
  now?: () => number;
  dryRun?: boolean;
  signal?: AbortSignal;
}

export async function cleanupStaleDaemonDiscoveryFiles(
  options: CleanupStaleDaemonDiscoveryFilesOptions,
): Promise<RuntimeHygieneSweepResult> {
  const result = emptyResult();
  if (options.signal?.aborted) {
    result.completed = false;
    return result;
  }
  const currentPid = options.currentPid ?? process.pid;
  const minAgeMs = options.minAgeMs ?? DEFAULT_DISCOVERY_MIN_AGE_MS;
  const corruptMinAgeMs =
    options.corruptMinAgeMs ?? DEFAULT_CORRUPT_DISCOVERY_MIN_AGE_MS;
  const isPidAlive = options.isPidAlive ?? isProcessAlive;
  const now = options.now ?? Date.now;
  const dryRun = options.dryRun === true;

  let daemonDirStat: Stats;
  try {
    daemonDirStat = await lstat(options.daemonDir);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return result;
    result.errors++;
    result.completed = false;
    return result;
  }
  if (!daemonDirStat.isDirectory() || daemonDirStat.isSymbolicLink()) {
    result.skipped++;
    return result;
  }
  const currentNamespace = currentPidNamespace();

  let names: string[];
  try {
    names = await readdir(options.daemonDir);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return result;
    result.errors++;
    result.completed = false;
    return result;
  }

  for (const name of names.sort()) {
    if (options.signal?.aborted) {
      result.completed = false;
      break;
    }
    if (!DISCOVERY_FILE_RE.test(name)) continue;
    result.scanned++;
    const filePath = path.join(options.daemonDir, name);
    const read = await readRegularFileNoFollow(filePath);
    if (read.status === 'missing') {
      result.skipped++;
      continue;
    }
    if (read.status === 'unsafe') {
      result.skipped++;
      continue;
    }
    if (read.status === 'error') {
      result.errors++;
      continue;
    }

    const ageMs = now() - read.stat.mtimeMs;
    const record = parseJsonRecord(read.content);
    const pid = record?.['pid'];
    if (!isPositiveSafeInteger(pid)) {
      if (ageMs < corruptMinAgeMs) {
        result.skipped++;
        continue;
      }
      result.matched++;
      if (!dryRun) {
        await removeRegularFileUnchanged(filePath, read.stat, result);
      }
      continue;
    }

    const recordNamespace = record?.['pidNamespace'];
    if (
      pid === currentPid ||
      ageMs < minAgeMs ||
      (recordNamespace !== undefined && typeof recordNamespace !== 'string') ||
      !daemonPidNamespaceMatches(recordNamespace, currentNamespace) ||
      isPidAlive(pid)
    ) {
      result.skipped++;
      continue;
    }

    result.matched++;
    if (!dryRun) {
      const clearOccupancy =
        isValidDaemonDiscoveryRecord(record) &&
        daemonDiscoveryFilePath(record.port, options.daemonDir) === filePath
          ? () => removeDaemonOccupancyFiles({ record, path: filePath })
          : undefined;
      await removeRegularFileUnchanged(
        filePath,
        read.stat,
        result,
        clearOccupancy,
      );
    }
  }
  return result;
}

export interface CleanupStaleUpdateLeasesOptions {
  updatesDir: string;
  managedRoot?: string;
  currentPid?: number;
  minAgeMs?: number;
  isPidAlive?: (pid: number) => boolean;
  now?: () => number;
  dryRun?: boolean;
  signal?: AbortSignal;
}

export async function cleanupStaleUpdateLeases(
  options: CleanupStaleUpdateLeasesOptions,
): Promise<RuntimeHygieneSweepResult> {
  const result = emptyResult();
  if (options.signal?.aborted) {
    result.completed = false;
    return result;
  }
  const currentPid = options.currentPid ?? process.pid;
  const minAgeMs = options.minAgeMs ?? DEFAULT_LEASE_MIN_AGE_MS;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const now = options.now ?? Date.now;
  const dryRun = options.dryRun === true;

  if (options.managedRoot) {
    const realManagedRoot = await safeRealpath(options.managedRoot);
    const outcome = await verifyNoSymlinkAncestors(
      options.managedRoot,
      realManagedRoot,
      options.updatesDir,
    );
    if (outcome === 'missing') return result;
    if (outcome !== 'ok') {
      result.skipped++;
      if (outcome === 'error') result.completed = false;
      return result;
    }
  }

  let launchers: string[];
  try {
    launchers = await readdir(options.updatesDir);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return result;
    result.errors++;
    result.completed = false;
    return result;
  }

  for (const launcher of launchers.sort()) {
    if (options.signal?.aborted) {
      result.completed = false;
      break;
    }
    const launcherRoot = path.join(options.updatesDir, launcher);
    let launcherStat: Stats;
    try {
      launcherStat = await lstat(launcherRoot);
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') result.errors++;
      continue;
    }
    if (!launcherStat.isDirectory() || launcherStat.isSymbolicLink()) continue;

    const leasesDir = path.join(launcherRoot, 'leases');
    let leasesStat: Stats;
    try {
      leasesStat = await lstat(leasesDir);
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') result.errors++;
      continue;
    }
    if (!leasesStat.isDirectory() || leasesStat.isSymbolicLink()) continue;

    let names: string[];
    try {
      names = await readdir(leasesDir);
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') result.errors++;
      continue;
    }

    for (const name of names.sort()) {
      if (options.signal?.aborted) {
        result.completed = false;
        break;
      }
      const match = LEASE_FILE_RE.exec(name);
      if (!match) continue;
      result.scanned++;
      const filePath = path.join(leasesDir, name);
      const read = await readRegularFileNoFollow(filePath);
      if (read.status === 'missing' || read.status === 'unsafe') {
        result.skipped++;
        continue;
      }
      if (read.status === 'error') {
        result.errors++;
        continue;
      }

      const filenamePid = Number(match[1]);
      const record = parseJsonRecord(read.content);
      if (!record || record['pid'] !== filenamePid) {
        result.skipped++;
        continue;
      }
      const pid = record['pid'];
      if (!isPositiveSafeInteger(pid)) {
        result.skipped++;
        continue;
      }
      const recordPidNamespace = record['pidNs'];
      if (typeof recordPidNamespace === 'number') {
        const ownNamespace = readPidNamespaceId();
        if (ownNamespace === null || recordPidNamespace !== ownNamespace) {
          result.skipped++;
          continue;
        }
      }
      const ageMs = now() - read.stat.mtimeMs;
      if (pid === currentPid || isPidAlive(pid) || ageMs < minAgeMs) {
        result.skipped++;
        continue;
      }

      result.matched++;
      if (!dryRun) {
        await removeRegularFileUnchanged(filePath, read.stat, result);
      }
    }
  }
  return result;
}

export interface CleanupOldRunLogDirsOptions {
  logsDir: string;
  cutoffDate: Date;
  isPidAlive?: (pid: number) => boolean;
  dryRun?: boolean;
  signal?: AbortSignal;
}

export async function cleanupOldRunLogDirs(
  options: CleanupOldRunLogDirsOptions,
): Promise<RuntimeHygieneSweepResult> {
  const result = emptyResult();
  if (options.signal?.aborted) {
    result.completed = false;
    return result;
  }
  const dryRun = options.dryRun === true;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;

  let logsStat: Stats;
  try {
    logsStat = await lstat(options.logsDir);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return result;
    result.errors++;
    result.completed = false;
    return result;
  }
  if (!logsStat.isDirectory() || logsStat.isSymbolicLink()) {
    result.skipped++;
    return result;
  }

  const runsDir = path.join(options.logsDir, 'runs');
  let runsStat: Stats;
  try {
    runsStat = await lstat(runsDir);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return result;
    result.errors++;
    result.completed = false;
    return result;
  }
  if (!runsStat.isDirectory() || runsStat.isSymbolicLink()) {
    result.skipped++;
    return result;
  }
  const realRunsDir = await safeRealpath(runsDir);
  if (!realRunsDir) {
    result.errors++;
    result.completed = false;
    return result;
  }

  const protectedDirs = new Set<string>();
  try {
    const linkTarget = await readlink(path.join(options.logsDir, 'latest'));
    const resolvedTarget = path.resolve(options.logsDir, linkTarget);
    protectedDirs.add(resolvedTarget);
    const realTarget = await safeRealpath(resolvedTarget);
    if (realTarget) protectedDirs.add(realTarget);
  } catch {
    // Missing or unreadable latest link protects nothing extra.
  }

  let names: string[];
  try {
    names = await readdir(runsDir);
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return result;
    result.errors++;
    result.completed = false;
    return result;
  }

  const cutoffMs = options.cutoffDate.getTime();
  for (const name of names.sort()) {
    if (options.signal?.aborted) {
      result.completed = false;
      break;
    }
    const dirPath = path.join(runsDir, name);
    let stat: Stats;
    try {
      stat = await lstat(dirPath);
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') {
        result.skipped++;
        continue;
      }
      result.errors++;
      continue;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      result.skipped++;
      continue;
    }
    result.scanned++;

    const realDirPath = await safeRealpath(dirPath);
    if (
      protectedDirs.has(dirPath) ||
      (realDirPath !== undefined && protectedDirs.has(realDirPath))
    ) {
      result.skipped++;
      continue;
    }
    if (stat.mtimeMs >= cutoffMs) {
      result.skipped++;
      continue;
    }

    const livePid = runLogDirPid(name);
    if (livePid !== undefined && isPidAlive(livePid)) {
      result.skipped++;
      continue;
    }

    result.matched++;
    if (dryRun) continue;

    const outcome = await verifyNoSymlinkAncestors(
      runsDir,
      realRunsDir,
      dirPath,
    );
    if (outcome !== 'ok') {
      if (outcome === 'error') result.errors++;
      else result.skipped++;
      continue;
    }
    try {
      await rm(dirPath, { recursive: true, force: false });
      result.removed++;
      result.removedPaths.push(dirPath);
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') result.skipped++;
      else result.errors++;
      continue;
    }
    const auditsDir = path.join(options.logsDir, 'audits');
    try {
      const auditsStat = await lstat(auditsDir);
      if (!auditsStat.isDirectory() || auditsStat.isSymbolicLink()) continue;
      const realAuditsDir = await safeRealpath(auditsDir);
      if (!realAuditsDir) {
        result.errors++;
        continue;
      }
      const auditDir = path.join(auditsDir, name);
      try {
        const auditStat = await lstat(auditDir);
        if (!auditStat.isDirectory() || auditStat.isSymbolicLink()) continue;
      } catch (error) {
        if (errnoCode(error) === 'ENOENT') continue;
        result.errors++;
        continue;
      }
      const auditOutcome = await verifyNoSymlinkAncestors(
        auditsDir,
        realAuditsDir,
        auditDir,
      );
      if (auditOutcome !== 'ok') {
        if (auditOutcome === 'error') result.errors++;
        continue;
      }
      try {
        await rm(auditDir, { recursive: true, force: false });
        result.removed++;
        result.removedPaths.push(auditDir);
      } catch (error) {
        if (errnoCode(error) !== 'ENOENT') result.errors++;
      }
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') result.errors++;
    }
  }
  return result;
}
