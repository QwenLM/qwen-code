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
  opts: { force: boolean },
) => Promise<DaemonGitWorktreeRemoveResult>;

export interface WorktreeCleanupRemovedItem {
  path: string;
  name: string;
  directoryRemains: boolean;
  /** Present only when the removal was explicitly confirmed to run with force. */
  forced?: true;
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
  /** Present only once at least one forced removal succeeded. */
  forced?: number;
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
    /**
     * Paths the user explicitly opted into force-removing. Force is only ever
     * used for entries that are both listed here and classified as
     * `isForceCleanEligible`; every other removal stays `force: false`.
     */
    forcePaths?: ReadonlySet<string>;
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
  const safeQueue: Array<{ entry: WorktreeGovernanceEntry; force: boolean }> =
    [];
  let forcedRemoved = 0;

  const emitProgress = () => {
    options.onProgress?.({
      total,
      completed: removed.length + skipped.length + refused.length,
      removed: removed.length,
      skipped: skipped.length,
      refused: refused.length,
      ...(forcedRemoved > 0 ? { forced: forcedRemoved } : {}),
    });
  };

  // Defense in depth: re-check safety before issuing any delete RPC so dirty,
  // main, workspace, locked, or active-session worktrees can never be removed
  // through the batch path even if passed programmatically. Force likewise
  // requires both explicit confirmation and eligibility.
  for (const entry of unique) {
    if (entry.isSafeToClean) {
      safeQueue.push({ entry, force: false });
    } else if (
      options.forcePaths?.has(entry.worktree.path) &&
      entry.isForceCleanEligible
    ) {
      safeQueue.push({ entry, force: true });
    } else {
      skipped.push({
        path: entry.worktree.path,
        name: getWorktreeDisplayName(entry.worktree),
        reason: entry.blockReason ?? 'status_unavailable',
      });
    }
  }
  emitProgress();

  let cursor = 0;
  let aborted = false;
  const workerCount = Math.min(
    Math.max(1, options.concurrency ?? DEFAULT_CLEANUP_CONCURRENCY),
    safeQueue.length,
  );

  const recordRemoved = (item: WorktreeCleanupRemovedItem) => {
    removed.push(item);
    if (item.forced) forcedRemoved += 1;
  };

  const runWorker = async () => {
    while (cursor < safeQueue.length) {
      if (options.signal?.aborted) {
        aborted = true;
        break;
      }
      const index = cursor++;
      const queued = safeQueue[index];
      if (!queued) break;
      const { entry, force } = queued;
      const name = getWorktreeDisplayName(entry.worktree);
      try {
        const result = await removeWorktree(entry.worktree.path, { force });
        recordRemoved({
          path: entry.worktree.path,
          name,
          directoryRemains: result?.directoryRemains === true,
          ...(force ? { forced: true as const } : {}),
        });
      } catch (error) {
        const parsed = extractRefusal(error);
        if (parsed.code === 'worktree_not_found') {
          recordRemoved({
            path: entry.worktree.path,
            name,
            directoryRemains: false,
            ...(force ? { forced: true as const } : {}),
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
      const queued = safeQueue[cursor++];
      if (!queued) break;
      skipped.push({
        path: queued.entry.worktree.path,
        name: getWorktreeDisplayName(queued.entry.worktree),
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
