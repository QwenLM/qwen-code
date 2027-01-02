/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Dirent, Stats } from 'node:fs';
import { lstat, opendir, readdir, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { safeRealpath } from '@qwen-code/qwen-code-core/utils/fs-safety.js';
import { isSubpath } from '@qwen-code/qwen-code-core/utils/paths.js';
import { DEFAULT_WORKTREE_ROOT } from '@qwen-code/qwen-code-core/utils/worktree-root.js';

export const DEFAULT_STORAGE_INVENTORY_TOP_N = 10;
export const DEFAULT_STORAGE_INVENTORY_MAX_DURATION_MS = 3_000;
export const DEFAULT_STORAGE_INVENTORY_MAX_ENTRIES = 100_000;
export const DEFAULT_STORAGE_INVENTORY_MAX_DEPTH = 8;
export const DEFAULT_LARGE_TRANSCRIPT_THRESHOLD_BYTES = 50 * 1024 * 1024;

export const STORAGE_INVENTORY_TOP_LEVEL_DIRS = [
  'projects',
  'backups',
  'file-history',
  'updates',
  'tmp',
  'cron',
  'logs',
  'session-backups',
  'daemon',
] as const;

export const RECLAIMABLE_WORKTREE_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  'dist',
]);

export function artifactPathKey(
  value: string,
  platform = process.platform,
): string {
  if (platform === 'darwin') return value.normalize('NFC').toLowerCase();
  if (platform === 'win32') return value.toLowerCase();
  return value;
}

export function isReclaimableWorktreeDirName(
  name: string,
  platform = process.platform,
): boolean {
  return RECLAIMABLE_WORKTREE_DIRS.has(artifactPathKey(name, platform));
}

export function previewFileBytes(stat: Pick<Stats, 'size' | 'blocks'>): number {
  if (stat.size === 0) return 0;
  return stat.blocks > 0 ? Math.min(stat.size, stat.blocks * 512) : stat.size;
}

export interface StorageInventoryWorkspace {
  readonly workspaceCwd: string;
  readonly sessionRuntimeBaseDir?: string;
  readonly activeSessionCwds?: readonly string[];
}

export interface DaemonStorageInventoryOptions {
  readonly qwenHome?: string;
  readonly workspaces?: readonly StorageInventoryWorkspace[];
  readonly topN?: number;
  readonly maxDurationMs?: number;
  readonly maxEntries?: number;
  readonly maxDepth?: number;
  readonly largeTranscriptThresholdBytes?: number;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}

export interface StorageInventoryTopLevelDir {
  name: string;
  path: string;
  exists: boolean;
  bytes: number;
  files: number;
}

export interface StorageInventoryWorktree {
  workspaceCwd: string;
  path: string;
  bytes: number;
  reclaimableBytes: number;
  inUse: boolean;
  inUseReasons: Array<'registered-workspace' | 'active-session'>;
}

export interface StorageInventoryTranscript {
  workspaceCwd: string;
  path: string;
  bytes: number;
  mtimeMs: number;
}

export interface StorageInventoryBackupFile {
  path: string;
  bytes: number;
  mtimeMs: number;
}

export interface DaemonStorageInventory {
  generatedAt: string;
  truncated: boolean;
  qwenHome: string;
  topLevelDirs: StorageInventoryTopLevelDir[];
  worktrees: StorageInventoryWorktree[];
  largeTranscripts: StorageInventoryTranscript[];
  backups: StorageInventoryBackupFile[];
  reclaimableSummary: {
    totalWorktreeBytes: number;
    reclaimableWorktreeBytes: number;
    inUseWorktreeBytes: number;
    worktreeCount: number;
    inUseWorktreeCount: number;
    topLevelDirsBytes: number;
    largeTranscriptsBytes: number;
    backupBytes: number;
  };
}

interface InventoryBudgetOptions {
  maxEntries: number;
  maxDepth: number;
  deadlineMs: number;
  now: () => number;
  signal?: AbortSignal;
}

export class InventoryBudget {
  entries = 0;
  truncated = false;

  constructor(private readonly options: InventoryBudgetOptions) {}

  get maxDepth(): number {
    return this.options.maxDepth;
  }

  canContinue(): boolean {
    if (this.options.signal?.aborted) {
      this.truncated = true;
      return false;
    }
    if (this.options.now() >= this.options.deadlineMs) {
      this.truncated = true;
      return false;
    }
    if (this.entries >= this.options.maxEntries) {
      this.truncated = true;
      return false;
    }
    return true;
  }

  consume(): boolean {
    if (!this.canContinue()) return false;
    this.entries++;
    return true;
  }
}

interface SubtreeMeasure {
  bytes: number;
  files: number;
  reclaimableBytes: number;
}

export async function measureWorktreePreview(
  rootPath: string,
  rootStat: Stats,
  budget: InventoryBudget,
) {
  const artifactParents = new Set<string>();
  const result = await measureSubtree(
    rootPath,
    rootStat,
    budget,
    RECLAIMABLE_WORKTREE_DIRS,
    { artifactParents },
  );
  return budget.truncated || !budget.canContinue()
    ? null
    : { ...result, artifactParents };
}

async function measureSubtree(
  rootPath: string,
  rootStat: Stats,
  budget: InventoryBudget,
  reclaimableDirNames?: ReadonlySet<string>,
  preview?: { artifactParents: Set<string> },
): Promise<SubtreeMeasure> {
  const measure: SubtreeMeasure = { bytes: 0, files: 0, reclaimableBytes: 0 };
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return measure;

  const stack: Array<{ dir: string; depth: number; reclaimable: boolean }> = [
    { dir: rootPath, depth: 0, reclaimable: false },
  ];
  outer: while (stack.length > 0) {
    if (!budget.canContinue()) break;
    const current = stack.pop()!;
    try {
      if (preview && (await realpath(current.dir)) !== current.dir) {
        budget.truncated = true;
        break;
      }
      const entries = preview
        ? await opendir(current.dir)
        : await readdir(current.dir, { withFileTypes: true });
      let hasHead = false;
      let hasObjects = false;
      let hasRefs = false;
      for await (const entry of entries) {
        if (!budget.consume()) break outer;
        const entryPath = path.join(current.dir, entry.name);
        let stat: Stats;
        try {
          stat = await lstat(entryPath);
        } catch {
          if (preview) budget.truncated = true;
          continue;
        }
        if (preview) {
          const marker = entry.name.toLowerCase();
          hasHead ||= marker === 'head';
          hasObjects ||=
            marker === 'objects' &&
            (stat.isDirectory() || stat.isSymbolicLink());
          hasRefs ||=
            marker === 'refs' && (stat.isDirectory() || stat.isSymbolicLink());
          if (
            stat.dev !== rootStat.dev ||
            (current.depth > 0 &&
              (marker === '.git' || (hasHead && hasObjects && hasRefs)))
          ) {
            budget.truncated = true;
            break outer;
          }
        }
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) {
          const nextDepth = current.depth + 1;
          if (nextDepth > budget.maxDepth) {
            budget.truncated = true;
            continue;
          }
          const reclaimable =
            current.reclaimable ||
            (reclaimableDirNames === RECLAIMABLE_WORKTREE_DIRS
              ? isReclaimableWorktreeDirName(entry.name)
              : reclaimableDirNames?.has(entry.name) === true);
          if (preview && reclaimable && !current.reclaimable) {
            // Git records only the gitlink, never the files below it.
            const parts = artifactPathKey(
              path.relative(rootPath, entryPath),
            ).split(path.sep);
            while (parts.length > 1) {
              parts.pop();
              preview.artifactParents.add(parts.join('/'));
            }
          }
          stack.push({ dir: entryPath, depth: nextDepth, reclaimable });
        } else if (stat.isFile()) {
          if (preview && stat.nlink !== 1) continue;
          const bytes = preview ? previewFileBytes(stat) : stat.size;
          measure.files++;
          measure.bytes += bytes;
          if (current.reclaimable) measure.reclaimableBytes += bytes;
        }
      }
    } catch {
      if (preview) budget.truncated = true;
    }
  }
  return measure;
}

async function collectLargestFiles(
  rootPath: string,
  rootStat: Stats,
  budget: InventoryBudget,
  keep: number,
): Promise<{ files: StorageInventoryBackupFile[]; totalBytes: number }> {
  const files: StorageInventoryBackupFile[] = [];
  let totalBytes = 0;
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || keep <= 0) {
    return { files, totalBytes };
  }
  const stack: Array<{ dir: string; depth: number }> = [
    { dir: rootPath, depth: 0 },
  ];
  outer: while (stack.length > 0) {
    if (!budget.canContinue()) break;
    const current = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!budget.consume()) break outer;
      const entryPath = path.join(current.dir, entry.name);
      let stat: Stats;
      try {
        stat = await lstat(entryPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        const nextDepth = current.depth + 1;
        if (nextDepth > budget.maxDepth) {
          budget.truncated = true;
          continue;
        }
        stack.push({ dir: entryPath, depth: nextDepth });
      } else if (stat.isFile()) {
        totalBytes += stat.size;
        files.push({
          path: entryPath,
          bytes: stat.size,
          mtimeMs: stat.mtimeMs,
        });
        if (files.length > keep * 4) {
          files.sort(compareBySizeDesc);
          files.length = keep;
        }
      }
    }
  }
  files.sort(compareBySizeDesc);
  return { files: files.slice(0, keep), totalBytes };
}

function compareBySizeDesc(
  left: { bytes: number; path: string },
  right: { bytes: number; path: string },
): number {
  return right.bytes - left.bytes || left.path.localeCompare(right.path);
}

function clampPositiveInteger(
  value: number | undefined,
  fallback: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

async function canonicalPath(targetPath: string): Promise<string> {
  const resolved = path.resolve(targetPath);
  return (await safeRealpath(resolved)) ?? resolved;
}

async function measureTopLevelDirs(
  qwenHome: string,
  budget: InventoryBudget,
): Promise<StorageInventoryTopLevelDir[]> {
  const results: StorageInventoryTopLevelDir[] = [];
  for (const name of STORAGE_INVENTORY_TOP_LEVEL_DIRS) {
    if (!budget.canContinue()) break;
    const dirPath = path.join(qwenHome, name);
    let stat: Stats;
    try {
      stat = await lstat(dirPath);
    } catch {
      results.push({
        name,
        path: dirPath,
        exists: false,
        bytes: 0,
        files: 0,
      });
      continue;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      results.push({
        name,
        path: dirPath,
        exists: false,
        bytes: 0,
        files: 0,
      });
      continue;
    }
    const measured = await measureSubtree(dirPath, stat, budget);
    results.push({
      name,
      path: dirPath,
      exists: true,
      bytes: measured.bytes,
      files: measured.files,
    });
  }
  return results;
}

async function scanWorktrees(
  workspaces: readonly StorageInventoryWorkspace[],
  budget: InventoryBudget,
): Promise<StorageInventoryWorktree[]> {
  const registeredCwds = await Promise.all(
    workspaces.map((workspace) => canonicalPath(workspace.workspaceCwd)),
  );
  const activeSessionCwds = await Promise.all(
    workspaces.flatMap((workspace) =>
      (workspace.activeSessionCwds ?? []).map((cwd) => canonicalPath(cwd)),
    ),
  );
  const worktrees: StorageInventoryWorktree[] = [];

  outer: for (const workspace of workspaces) {
    if (!budget.canContinue()) break;
    const workspaceCwd = path.resolve(workspace.workspaceCwd);
    const worktreesRoot = path.join(workspaceCwd, DEFAULT_WORKTREE_ROOT);
    let rootStat: Stats;
    try {
      rootStat = await lstat(worktreesRoot);
    } catch {
      continue;
    }
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) continue;
    let names: string[];
    try {
      names = await readdir(worktreesRoot);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (!budget.consume()) break outer;
      const worktreePath = path.join(worktreesRoot, name);
      let stat: Stats;
      try {
        stat = await lstat(worktreePath);
      } catch {
        continue;
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      const measured = await measureSubtree(
        worktreePath,
        stat,
        budget,
        RECLAIMABLE_WORKTREE_DIRS,
      );
      const canonicalWorktree = await canonicalPath(worktreePath);
      const inUseReasons: StorageInventoryWorktree['inUseReasons'] = [];
      if (registeredCwds.some((cwd) => isSubpath(canonicalWorktree, cwd))) {
        inUseReasons.push('registered-workspace');
      }
      if (activeSessionCwds.some((cwd) => isSubpath(canonicalWorktree, cwd))) {
        inUseReasons.push('active-session');
      }
      worktrees.push({
        workspaceCwd: workspace.workspaceCwd,
        path: worktreePath,
        bytes: measured.bytes,
        reclaimableBytes: measured.reclaimableBytes,
        inUse: inUseReasons.length > 0,
        inUseReasons,
      });
      if (!budget.canContinue()) break outer;
    }
  }
  return worktrees;
}

async function scanLargeTranscripts(
  workspaces: readonly StorageInventoryWorkspace[],
  qwenHome: string,
  budget: InventoryBudget,
  thresholdBytes: number,
  keep: number,
): Promise<{ transcripts: StorageInventoryTranscript[]; totalBytes: number }> {
  const transcripts: StorageInventoryTranscript[] = [];
  let totalBytes = 0;
  if (keep <= 0) return { transcripts, totalBytes };

  outer: for (const workspace of workspaces) {
    if (!budget.canContinue()) break;
    const baseDir = workspace.sessionRuntimeBaseDir ?? qwenHome;
    const chatsDir = path.join(
      new Storage(workspace.workspaceCwd, baseDir).getProjectDir(),
      'chats',
    );
    let chatsStat: Stats;
    try {
      chatsStat = await lstat(chatsDir);
    } catch {
      continue;
    }
    if (!chatsStat.isDirectory() || chatsStat.isSymbolicLink()) continue;
    let names: string[];
    try {
      names = await readdir(chatsDir);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (!budget.consume()) break outer;
      if (!name.endsWith('.jsonl')) continue;
      const filePath = path.join(chatsDir, name);
      let stat: Stats;
      try {
        stat = await lstat(filePath);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      if (stat.size < thresholdBytes) continue;
      totalBytes += stat.size;
      transcripts.push({
        workspaceCwd: workspace.workspaceCwd,
        path: filePath,
        bytes: stat.size,
        mtimeMs: stat.mtimeMs,
      });
      if (transcripts.length > keep * 4) {
        transcripts.sort(compareBySizeDesc);
        transcripts.length = keep;
      }
    }
  }
  transcripts.sort(compareBySizeDesc);
  return { transcripts: transcripts.slice(0, keep), totalBytes };
}

async function scanBackups(
  qwenHome: string,
  budget: InventoryBudget,
  keep: number,
): Promise<{ files: StorageInventoryBackupFile[]; totalBytes: number }> {
  const backupsDir = path.join(qwenHome, 'backups');
  let stat: Stats;
  try {
    stat = await lstat(backupsDir);
  } catch {
    return { files: [], totalBytes: 0 };
  }
  return collectLargestFiles(backupsDir, stat, budget, keep);
}

export async function collectDaemonStorageInventory(
  options: DaemonStorageInventoryOptions = {},
): Promise<DaemonStorageInventory> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const qwenHome = path.resolve(options.qwenHome ?? Storage.getGlobalQwenDir());
  const workspaces = options.workspaces ?? [];
  const topN = clampPositiveInteger(
    options.topN,
    DEFAULT_STORAGE_INVENTORY_TOP_N,
  );
  const maxDurationMs = clampPositiveInteger(
    options.maxDurationMs,
    DEFAULT_STORAGE_INVENTORY_MAX_DURATION_MS,
  );
  const maxEntries = Math.max(
    1,
    clampPositiveInteger(
      options.maxEntries,
      DEFAULT_STORAGE_INVENTORY_MAX_ENTRIES,
    ),
  );
  const maxDepth = Math.max(
    1,
    clampPositiveInteger(options.maxDepth, DEFAULT_STORAGE_INVENTORY_MAX_DEPTH),
  );
  const thresholdBytes =
    options.largeTranscriptThresholdBytes ??
    DEFAULT_LARGE_TRANSCRIPT_THRESHOLD_BYTES;
  const budget = new InventoryBudget({
    maxEntries,
    maxDepth,
    deadlineMs: startedAt + maxDurationMs,
    now,
    signal: options.signal,
  });

  const topLevelDirs = await measureTopLevelDirs(qwenHome, budget);
  const allWorktrees = await scanWorktrees(workspaces, budget);
  const transcriptScan = await scanLargeTranscripts(
    workspaces,
    qwenHome,
    budget,
    thresholdBytes,
    topN,
  );
  const backupScan = await scanBackups(qwenHome, budget, topN);

  const totalWorktreeBytes = allWorktrees.reduce(
    (sum, worktree) => sum + worktree.bytes,
    0,
  );
  const inUseWorktrees = allWorktrees.filter((worktree) => worktree.inUse);
  const inUseWorktreeBytes = inUseWorktrees.reduce(
    (sum, worktree) => sum + worktree.bytes,
    0,
  );
  const reclaimableWorktreeBytes = allWorktrees
    .filter((worktree) => !worktree.inUse)
    .reduce((sum, worktree) => sum + worktree.reclaimableBytes, 0);
  const topLevelDirsBytes = topLevelDirs.reduce(
    (sum, dir) => sum + dir.bytes,
    0,
  );

  const worktrees = allWorktrees.slice().sort(compareBySizeDesc).slice(0, topN);

  return {
    generatedAt: new Date(now()).toISOString(),
    truncated: budget.truncated,
    qwenHome,
    topLevelDirs,
    worktrees,
    largeTranscripts: transcriptScan.transcripts,
    backups: backupScan.files,
    reclaimableSummary: {
      totalWorktreeBytes,
      reclaimableWorktreeBytes,
      inUseWorktreeBytes,
      worktreeCount: allWorktrees.length,
      inUseWorktreeCount: inUseWorktrees.length,
      topLevelDirsBytes,
      largeTranscriptsBytes: transcriptScan.totalBytes,
      backupBytes: backupScan.totalBytes,
    },
  };
}
