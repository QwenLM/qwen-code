/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonGitWorktreeRemoveResult } from '@qwen-code/sdk/daemon';
import {
  getWorktreeDisplayName,
  type WorktreeGovernanceEntry,
  type WorktreeSafetyBlockReason,
} from './worktree-cleanup-model';

export const DEFAULT_CLEANUP_CONCURRENCY = 4;

export type WorktreeCleanupRemoveFn = (
  path: string,
  opts: { force: false },
) => Promise<DaemonGitWorktreeRemoveResult>;

export interface WorktreeCleanupRemovedItem {
  path: string;
  name: string;
  directoryRemains: boolean;
}

export interface WorktreeCleanupSkippedItem {
  path: string;
  name: string;
  reason: WorktreeSafetyBlockReason | 'aborted';
}

export interface WorktreeCleanupRefusedItem {
  path: string;
  name: string;
  code?: string;
  message: string;
}

export interface WorktreeCleanupProgress {
  total: number;
  completed: number;
  removed: number;
  skipped: number;
  refused: number;
}

export interface WorktreeCleanupSummary {
  total: number;
  removed: WorktreeCleanupRemovedItem[];
  skipped: WorktreeCleanupSkippedItem[];
  refused: WorktreeCleanupRefusedItem[];
  aborted: boolean;
}

function extractRefusal(error: unknown): { code?: string; message: string } {
  const body =
    error && typeof error === 'object'
      ? (error as { body?: unknown }).body
      : undefined;
  const record =
    body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  const code =
    typeof record?.['code'] === 'string' && record['code'].trim()
      ? record['code'].trim()
      : typeof record?.['error'] === 'string' && record['error'].trim()
        ? record['error'].trim()
        : undefined;
  const detail = [record?.['message'], record?.['detail'], record?.['reason']]
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0)
    ?.trim();
  const fallbackMessage =
    error instanceof Error && error.message.trim()
      ? error.message.trim()
      : String(error);
  return {
    ...(code ? { code } : {}),
    message: detail ?? fallbackMessage,
  };
}

export async function runBatchWorktreeCleanup(
  entries: readonly WorktreeGovernanceEntry[],
  removeWorktree: WorktreeCleanupRemoveFn,
  options: {
    concurrency?: number;
    signal?: AbortSignal;
    onProgress?: (progress: WorktreeCleanupProgress) => void;
  } = {},
): Promise<WorktreeCleanupSummary> {
  const seen = new Set<string>();
  const unique: WorktreeGovernanceEntry[] = [];
  for (const entry of entries) {
    if (seen.has(entry.worktree.path)) continue;
    seen.add(entry.worktree.path);
    unique.push(entry);
  }

  const total = unique.length;
  const removed: WorktreeCleanupRemovedItem[] = [];
  const skipped: WorktreeCleanupSkippedItem[] = [];
  const refused: WorktreeCleanupRefusedItem[] = [];
  const safeQueue: WorktreeGovernanceEntry[] = [];

  const emitProgress = () => {
    options.onProgress?.({
      total,
      completed: removed.length + skipped.length + refused.length,
      removed: removed.length,
      skipped: skipped.length,
      refused: refused.length,
    });
  };

  // Defense in depth: re-check safety before issuing any delete RPC so dirty,
  // main, workspace, locked, or active-session worktrees can never be removed
  // through the batch path even if passed programmatically.
  for (const entry of unique) {
    if (!entry.isSafeToClean) {
      skipped.push({
        path: entry.worktree.path,
        name: getWorktreeDisplayName(entry.worktree),
        reason: entry.blockReason ?? 'status_unavailable',
      });
    } else {
      safeQueue.push(entry);
    }
  }
  emitProgress();

  let cursor = 0;
  let aborted = false;
  const workerCount = Math.min(
    Math.max(1, options.concurrency ?? DEFAULT_CLEANUP_CONCURRENCY),
    safeQueue.length,
  );

  const runWorker = async () => {
    while (cursor < safeQueue.length) {
      if (options.signal?.aborted) {
        aborted = true;
        break;
      }
      const index = cursor++;
      const entry = safeQueue[index];
      if (!entry) break;
      const name = getWorktreeDisplayName(entry.worktree);
      try {
        const result = await removeWorktree(entry.worktree.path, {
          force: false,
        });
        removed.push({
          path: entry.worktree.path,
          name,
          directoryRemains: result?.directoryRemains === true,
        });
      } catch (error) {
        const parsed = extractRefusal(error);
        if (parsed.code === 'worktree_not_found') {
          removed.push({
            path: entry.worktree.path,
            name,
            directoryRemains: false,
          });
        } else {
          refused.push({
            path: entry.worktree.path,
            name,
            ...parsed,
          });
        }
      }
      emitProgress();
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  if (cursor < safeQueue.length) {
    aborted = true;
    while (cursor < safeQueue.length) {
      const entry = safeQueue[cursor++];
      if (!entry) break;
      skipped.push({
        path: entry.worktree.path,
        name: getWorktreeDisplayName(entry.worktree),
        reason: 'aborted',
      });
    }
    emitProgress();
  }

  return {
    total,
    removed,
    skipped,
    refused,
    aborted,
  };
}
