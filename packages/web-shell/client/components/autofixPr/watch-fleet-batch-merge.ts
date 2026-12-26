/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  enableWorkspaceGitHubPrAutoMerge,
  getWorkspaceGitHubPrMergeInfo,
  mergeWorkspaceGitHubPr,
  type DaemonClient,
  type DaemonSessionPrEnableAutoMergeResult,
  type DaemonSessionPrMergeInfo,
  type DaemonSessionPrMergeMethod,
  type DaemonSessionPrMergeResult,
} from '@qwen-code/sdk/daemon';
import { matchesHexShaPrefix } from '../../utils/prAttention';
import {
  annotateAndOrderBatchMergeTargets,
  extractBatchMergeCollisionInfo,
  findMergedCollisionCause,
  type BatchMergeCollisionInfo,
  type BatchMergeOrderOptions,
  type MergeFailureSignal,
} from './watch-fleet-merge-order';
import {
  isFleetPrVerificationBlocked,
  type ClassifiedFleetPr,
  type WatchFleetFilter,
} from './watch-fleet-model';

export type { BatchMergeCollisionInfo, BatchMergeOrderOptions };

export interface BatchMergeTarget {
  prKey: string;
  prNumber: number;
  prUrl: string;
  repo?: string;
  title?: string;
  workspaceCwd: string;
  expectedHeadSha?: string;
  collision?: BatchMergeCollisionInfo;
}

export type BatchMergeItemStatus =
  | 'pending'
  | 'running'
  | 'merged'
  | 'auto_merged'
  | 'failed';

export type BatchMergeFailureKind = 'pr_closed';

export interface BatchMergeItemResult {
  target: BatchMergeTarget;
  status: BatchMergeItemStatus;
  method?: DaemonSessionPrMergeMethod;
  sha?: string;
  reason?: string;
  failureKind?: BatchMergeFailureKind;
  affectedByMergedPrKey?: string;
}

export interface BatchMergeSummary {
  total: number;
  merged: number;
  autoMerged: number;
  failed: number;
  cancelled: boolean;
  results: BatchMergeItemResult[];
}

export interface BatchMergeClient {
  getMergeInfo: (
    target: BatchMergeTarget,
    signal?: AbortSignal,
  ) => Promise<DaemonSessionPrMergeInfo>;
  merge: (
    target: BatchMergeTarget,
    options: { method: DaemonSessionPrMergeMethod; expectedHeadSha: string },
    signal?: AbortSignal,
  ) => Promise<DaemonSessionPrMergeResult>;
  enableAutoMerge: (
    target: BatchMergeTarget,
    options: { method: DaemonSessionPrMergeMethod; expectedHeadSha: string },
    signal?: AbortSignal,
  ) => Promise<DaemonSessionPrEnableAutoMergeResult>;
}

export interface RunWatchFleetBatchMergeOptions {
  method?: DaemonSessionPrMergeMethod;
  allowAutoMergeFallback?: boolean;
  signal?: AbortSignal;
  /** Already-merged PRs from earlier attempts (retry) for sibling conflict attribution. */
  previouslyMergedTargets?: readonly BatchMergeTarget[];
  /** Re-checked before starting each item and before every write (merge / auto-merge). */
  resolveBlockingReason?: (
    target: BatchMergeTarget,
  ) => string | ClassifiedMergeError | undefined;
  onItemUpdate?: (
    index: number,
    result: BatchMergeItemResult,
    allResults: readonly BatchMergeItemResult[],
  ) => void;
}

export function getFleetPrBatchMergeBlockReason(
  item: ClassifiedFleetPr | undefined,
  expectedHeadSha: string | undefined,
): string | ClassifiedMergeError | undefined {
  if (!item) return 'PR is no longer in the ready-to-merge list';
  if (item.prLinksUnconfirmed) {
    return 'PR links are still loading or failed to refresh; retry';
  }
  if (isFleetPrVerificationBlocked(item)) {
    return 'Sandboxed verification failed for the current HEAD';
  }
  const liveHead =
    item.headSha ?? item.activity?.headSha ?? item.watchEntry?.watch.headSha;
  const sameHead = matchesHexShaPrefix(expectedHeadSha, liveHead);
  if (expectedHeadSha && liveHead && !sameHead) {
    return 'HEAD SHA changed while the confirmation dialog was open';
  }
  if (item.bucket === 'ready_to_merge') return undefined;
  if (
    item.hasConflict &&
    sameHead &&
    !item.activity?.isDraft &&
    item.activity?.mergeStateStatus?.trim().toLowerCase() !== 'draft'
  ) {
    return { reason: 'PR has merge conflicts', signal: 'collision' };
  }
  return `PR is no longer ready to merge (${item.bucket})`;
}

export function isMergeableFleetPr(item: ClassifiedFleetPr): boolean {
  return (
    item.bucket === 'ready_to_merge' &&
    !item.prLinksUnconfirmed &&
    typeof item.workspaceCwd === 'string' &&
    item.workspaceCwd.trim().length > 0 &&
    Number.isSafeInteger(item.prNumber) &&
    item.prNumber > 0
  );
}

export function toBatchMergeTarget(
  item: ClassifiedFleetPr,
  precomputedCollision?: BatchMergeCollisionInfo,
): BatchMergeTarget | null {
  if (!isMergeableFleetPr(item) || !item.workspaceCwd) return null;
  const expectedHeadSha =
    item.headSha ?? item.activity?.headSha ?? item.watchEntry?.watch.headSha;
  const repo = item.repo ?? item.prKey.split('#')[0];
  const collision =
    precomputedCollision ?? extractBatchMergeCollisionInfo(item);
  return {
    prKey: item.prKey,
    prNumber: item.prNumber,
    prUrl: item.prUrl,
    ...(repo ? { repo } : {}),
    ...(item.title ? { title: item.title } : {}),
    workspaceCwd: item.workspaceCwd,
    ...(expectedHeadSha ? { expectedHeadSha } : {}),
    ...(collision ? { collision } : {}),
  };
}

export function selectBatchMergeTargets(
  items: readonly ClassifiedFleetPr[],
  options?: BatchMergeOrderOptions,
): BatchMergeTarget[] {
  const seen = new Set<string>();
  const mergeable: ClassifiedFleetPr[] = [];
  for (const item of items) {
    if (!isMergeableFleetPr(item) || seen.has(item.prKey)) continue;
    seen.add(item.prKey);
    mergeable.push(item);
  }
  return annotateAndOrderBatchMergeTargets(mergeable, options)
    .map(({ item, collision }) => toBatchMergeTarget(item, collision))
    .filter((target): target is BatchMergeTarget => target !== null);
}

export function selectFailedBatchMergeTargets(
  results: readonly BatchMergeItemResult[],
): BatchMergeTarget[] {
  return results
    .filter(
      (item) => item.status === 'failed' && item.failureKind !== 'pr_closed',
    )
    .map((item) => item.target);
}

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function formatMergeError(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  if (typeof error === 'string' && error.trim().length > 0) {
    return error.trim();
  }
  return 'Merge failed';
}

export interface ClassifiedMergeError {
  reason: string;
  signal: MergeFailureSignal;
}

function readStructuredError(error: unknown): {
  status?: number;
  code?: string;
} {
  if (typeof error !== 'object' || error === null) return {};
  const record = error as { status?: unknown; body?: unknown };
  const status =
    typeof record.status === 'number' && Number.isFinite(record.status)
      ? record.status
      : undefined;
  const body =
    typeof record.body === 'object' &&
    record.body !== null &&
    !Array.isArray(record.body)
      ? (record.body as { code?: unknown })
      : undefined;
  const code =
    typeof body?.code === 'string' && body.code.length > 0
      ? body.code
      : undefined;
  return {
    ...(status !== undefined ? { status } : {}),
    ...(code ? { code } : {}),
  };
}

/**
 * Map a thrown merge/auto-merge error onto a cause signal. Daemon error codes
 * are authoritative; only generic or unstructured failures fall back to the
 * tightened prose check in findMergedCollisionCause.
 */
export function classifyMergeError(error: unknown): ClassifiedMergeError {
  const reason = formatMergeError(error);
  const { status, code } = readStructuredError(error);
  switch (code) {
    case 'pr_merge_conflict':
      return { reason, signal: 'collision' };
    case 'pr_head_mismatch':
      return { reason, signal: 'head_mismatch' };
    case 'github_action_failed':
      return { reason, signal: 'prose' };
    // Core maps the canonical REST conflict rejection
    // `Pull Request is not mergeable (HTTP 405)` to unprocessable, so this
    // code still needs the prose check; non-collision text stays excluded.
    case 'pr_action_unprocessable':
      return { reason, signal: 'prose' };
    case 'pr_not_found':
    case 'pr_action_forbidden':
    case 'invalid_pr_action':
    case 'github_rate_limited':
    case 'github_timeout':
    case 'github_cli_unavailable':
      return { reason, signal: 'other' };
  }
  if (status !== undefined) return { reason, signal: 'other' };
  return { reason, signal: 'prose' };
}

function isAutoMergeFallbackEligibleError(error: unknown): boolean {
  const message = formatMergeError(error).toLowerCase();
  if (
    message.includes('conflict') ||
    message.includes('head branch was modified') ||
    message.includes('expected head') ||
    message.includes('sha mismatch') ||
    message.includes('not open') ||
    message.includes('draft')
  ) {
    return false;
  }
  return (
    message.includes('protected branch') ||
    message.includes('branch protection') ||
    message.includes('required status check') ||
    message.includes('required review') ||
    message.includes('approving review') ||
    message.includes('merge queue') ||
    message.includes('not mergeable') ||
    message.includes('blocked') ||
    message.includes('405')
  );
}

function isLikelyRepoSlug(value: string | undefined): value is string {
  if (!value) return false;
  const parts = value.split('/');
  return (
    (parts.length === 2 || parts.length === 3) &&
    parts.every((part) => part.length > 0 && !/\s/.test(part))
  );
}

function resolveTargetRepoSelector(
  target: BatchMergeTarget,
): string | undefined {
  const repo = target.repo?.trim();
  const prKeyRepo = target.prKey.split('#')[0]?.trim();
  if (repo && repo.split('/').length === 2 && isLikelyRepoSlug(prKeyRepo)) {
    const keyParts = prKeyRepo.split('/');
    if (
      keyParts.length === 3 &&
      keyParts[0]?.toLowerCase() !== 'github.com' &&
      `${keyParts[1]}/${keyParts[2]}`.toLowerCase() === repo.toLowerCase()
    ) {
      return prKeyRepo;
    }
  }
  if (isLikelyRepoSlug(repo)) return repo;
  if (isLikelyRepoSlug(prKeyRepo)) return prKeyRepo;
  return undefined;
}

function buildMergeSelector(
  target: BatchMergeTarget,
  signal?: AbortSignal,
): { repo?: string; signal?: AbortSignal } | undefined {
  const repo = resolveTargetRepoSelector(target);
  if (!repo && !signal) return undefined;
  return {
    ...(repo ? { repo } : {}),
    ...(signal ? { signal } : {}),
  };
}

export function createWorkspaceBatchMergeClient(
  client: Pick<DaemonClient, 'workspaceJsonRequest'>,
): BatchMergeClient {
  return {
    getMergeInfo: (target, signal) =>
      getWorkspaceGitHubPrMergeInfo(
        client,
        target.workspaceCwd,
        target.prNumber,
        buildMergeSelector(target, signal),
      ),
    merge: (target, options, signal) => {
      const repo = resolveTargetRepoSelector(target);
      return mergeWorkspaceGitHubPr(
        client,
        target.workspaceCwd,
        target.prNumber,
        repo ? { ...options, repo } : options,
        buildMergeSelector(target, signal),
      );
    },
    enableAutoMerge: (target, options, signal) => {
      const repo = resolveTargetRepoSelector(target);
      return enableWorkspaceGitHubPrAutoMerge(
        client,
        target.workspaceCwd,
        target.prNumber,
        repo ? { ...options, repo } : options,
        buildMergeSelector(target, signal),
      );
    },
  };
}

function summarizeResults(
  results: BatchMergeItemResult[],
  cancelled: boolean,
): BatchMergeSummary {
  let merged = 0;
  let autoMerged = 0;
  let failed = 0;
  for (const item of results) {
    if (item.status === 'merged') merged += 1;
    else if (item.status === 'auto_merged') autoMerged += 1;
    else if (item.status === 'failed') failed += 1;
  }
  return {
    total: results.length,
    merged,
    autoMerged,
    failed,
    cancelled,
    results,
  };
}

export async function runWatchFleetBatchMerge(
  targets: readonly BatchMergeTarget[],
  client: BatchMergeClient,
  options: RunWatchFleetBatchMergeOptions = {},
): Promise<BatchMergeSummary> {
  const method: DaemonSessionPrMergeMethod = options.method ?? 'squash';
  const allowAutoMergeFallback = options.allowAutoMergeFallback === true;
  const signal = options.signal;

  const results: BatchMergeItemResult[] = targets.map((target) => ({
    target,
    status: 'pending',
  }));

  const mergedTargets: BatchMergeTarget[] = [
    ...(options.previouslyMergedTargets ?? []),
  ];

  const emit = (index: number, next: BatchMergeItemResult) => {
    if (next.status === 'merged') mergedTargets.push(next.target);
    results[index] = next;
    options.onItemUpdate?.(index, next, [...results]);
  };

  const fail = (
    index: number,
    target: BatchMergeTarget,
    reason: string,
    failureSignal?: MergeFailureSignal,
    causeReason: string = reason,
  ) => {
    const cause = findMergedCollisionCause(
      target,
      mergedTargets,
      causeReason,
      failureSignal,
    );
    emit(index, {
      target,
      status: 'failed',
      reason,
      ...(cause ? { affectedByMergedPrKey: cause } : {}),
    });
  };

  const failIfBlocked = (index: number, target: BatchMergeTarget) => {
    const block = options.resolveBlockingReason?.(target);
    if (!block) return false;
    if (typeof block === 'string') fail(index, target, block);
    else fail(index, target, block.reason, block.signal);
    return true;
  };

  let cancelled = false;

  for (let i = 0; i < targets.length; i += 1) {
    if (signal?.aborted) {
      cancelled = true;
      break;
    }

    const target = targets[i]!;
    emit(i, { target, status: 'running' });

    const expectedHeadSha = target.expectedHeadSha?.trim();
    if (
      !expectedHeadSha ||
      !matchesHexShaPrefix(expectedHeadSha, expectedHeadSha)
    ) {
      emit(i, {
        target,
        status: 'failed',
        reason: 'Expected HEAD SHA is missing or invalid; refresh and retry',
      });
      continue;
    }

    if (failIfBlocked(i, target)) continue;

    let info: DaemonSessionPrMergeInfo;
    try {
      info = await client.getMergeInfo(target, signal);
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        emit(i, { target, status: 'pending' });
        cancelled = true;
        break;
      }
      emit(i, {
        target,
        status: 'failed',
        reason: formatMergeError(error),
      });
      continue;
    }

    if (signal?.aborted) {
      emit(i, { target, status: 'pending' });
      cancelled = true;
      break;
    }

    if (info.state !== 'open') {
      emit(i, {
        target,
        status: 'failed',
        reason: `PR is no longer open (${info.state})`,
        failureKind: 'pr_closed',
      });
      continue;
    }

    if (info.isDraft || info.mergeStateStatus === 'draft') {
      emit(i, {
        target,
        status: 'failed',
        reason: 'PR is currently a draft',
      });
      continue;
    }

    const currentHeadSha = info.headSha?.trim();
    if (
      !currentHeadSha ||
      !matchesHexShaPrefix(currentHeadSha, currentHeadSha)
    ) {
      emit(i, {
        target,
        status: 'failed',
        reason: 'Unable to verify current HEAD SHA',
      });
      continue;
    }

    if (!matchesHexShaPrefix(expectedHeadSha, currentHeadSha)) {
      emit(i, {
        target,
        status: 'failed',
        reason: `HEAD SHA changed (${shortSha(expectedHeadSha)} → ${shortSha(currentHeadSha)})`,
      });
      continue;
    }

    if (info.mergeable === 'conflicting' || info.mergeStateStatus === 'dirty') {
      fail(i, target, 'PR has merge conflicts', 'collision');
      continue;
    }

    if (info.mergeable === undefined) {
      emit(i, {
        target,
        status: 'failed',
        reason: 'Mergeability is unavailable; refresh and retry',
      });
      continue;
    }

    if (info.mergeable === 'unknown' || info.mergeStateStatus === 'unknown') {
      emit(i, {
        target,
        status: 'failed',
        reason: 'Mergeability is still being calculated by GitHub',
      });
      continue;
    }

    if (info.mergeable !== 'mergeable') {
      fail(i, target, `PR is not mergeable (${info.mergeable})`, 'collision');
      continue;
    }

    if (info.mergeStateStatus === undefined) {
      emit(i, {
        target,
        status: 'failed',
        reason: 'Merge state is unavailable; refresh and retry',
      });
      continue;
    }

    if (!info.allowedMergeMethods.includes(method)) {
      emit(i, {
        target,
        status: 'failed',
        reason: `Merge method "${method}" is not allowed for this repository`,
      });
      continue;
    }

    const directMergeReady =
      info.mergeStateStatus === 'clean' ||
      info.mergeStateStatus === 'has_hooks';
    const blockedByProtection =
      info.mergeStateStatus === 'blocked' ||
      info.mergeStateStatus === 'behind' ||
      info.mergeStateStatus === 'unstable';

    if (!directMergeReady && !blockedByProtection) {
      emit(i, {
        target,
        status: 'failed',
        reason: `Merge state "${info.mergeStateStatus}" is not mergeable; refresh and retry`,
      });
      continue;
    }

    if (blockedByProtection) {
      const isBehind = info.mergeStateStatus === 'behind';
      if (!allowAutoMergeFallback) {
        fail(
          i,
          target,
          `PR cannot be merged directly (${info.mergeStateStatus})`,
          isBehind ? 'stale' : 'other',
        );
        continue;
      }
      if (!info.autoMergeAllowed) {
        fail(
          i,
          target,
          `PR is ${info.mergeStateStatus} and repository does not allow Auto-Merge`,
          isBehind ? 'stale' : 'other',
        );
        continue;
      }
      if (failIfBlocked(i, target)) continue;
      if (info.autoMergeRequest !== null) {
        emit(i, {
          target,
          status: 'auto_merged',
          method: info.autoMergeRequest.mergeMethod ?? method,
        });
        continue;
      }
      try {
        const autoRes = await client.enableAutoMerge(
          target,
          { method, expectedHeadSha: currentHeadSha },
          signal,
        );
        if (autoRes.autoMergeEnabled !== true) {
          fail(
            i,
            target,
            'Auto-Merge was not enabled',
            isBehind ? 'stale' : 'other',
          );
        } else {
          emit(i, {
            target,
            status: 'auto_merged',
            method: autoRes.method,
          });
        }
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) {
          emit(i, { target, status: 'pending' });
          cancelled = true;
          break;
        }
        const classified = classifyMergeError(error);
        fail(i, target, classified.reason, classified.signal);
      }
      continue;
    }

    if (failIfBlocked(i, target)) continue;

    try {
      const mergedRes = await client.merge(
        target,
        { method, expectedHeadSha: currentHeadSha },
        signal,
      );
      if (mergedRes.merged !== true) {
        fail(
          i,
          target,
          mergedRes.message?.trim() || 'Merge did not complete on GitHub',
        );
      } else {
        emit(i, {
          target,
          status: 'merged',
          method: mergedRes.method,
          ...(mergedRes.sha ? { sha: mergedRes.sha } : {}),
        });
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        emit(i, { target, status: 'pending' });
        cancelled = true;
        break;
      }
      if (
        allowAutoMergeFallback &&
        info.autoMergeAllowed &&
        isAutoMergeFallbackEligibleError(error)
      ) {
        const directFailure = classifyMergeError(error);
        if (failIfBlocked(i, target)) continue;
        if (info.autoMergeRequest !== null) {
          emit(i, {
            target,
            status: 'auto_merged',
            method: info.autoMergeRequest.mergeMethod ?? method,
          });
          continue;
        }
        try {
          const autoRes = await client.enableAutoMerge(
            target,
            { method, expectedHeadSha: currentHeadSha },
            signal,
          );
          if (autoRes.autoMergeEnabled !== true) {
            fail(
              i,
              target,
              'Auto-Merge was not enabled',
              directFailure.signal,
              directFailure.reason,
            );
          } else {
            emit(i, {
              target,
              status: 'auto_merged',
              method: autoRes.method,
            });
          }
          continue;
        } catch (autoError) {
          if (signal?.aborted || isAbortError(autoError)) {
            emit(i, { target, status: 'pending' });
            cancelled = true;
            break;
          }
          const classified = classifyMergeError(autoError);
          fail(i, target, classified.reason, classified.signal);
          continue;
        }
      }
      const classified = classifyMergeError(error);
      fail(i, target, classified.reason, classified.signal);
    }
  }

  return summarizeResults(results, cancelled);
}

export interface UseWatchFleetBatchMergeOptions {
  visibleClassified: readonly ClassifiedFleetPr[];
  allClassified?: readonly ClassifiedFleetPr[];
  watchSelectedTargets: readonly ClassifiedFleetPr[];
  decisionFilter: WatchFleetFilter;
  disabled: boolean;
  onRefreshAfterMerge: () => void;
}

export function useWatchFleetBatchMerge({
  visibleClassified,
  allClassified,
  watchSelectedTargets,
  decisionFilter,
  disabled,
  onRefreshAfterMerge,
}: UseWatchFleetBatchMergeOptions) {
  const [dialogTargets, setDialogTargets] = useState<BatchMergeTarget[] | null>(
    null,
  );
  const [readySelectedKeys, setReadySelectedKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [readySelectionTouched, setReadySelectionTouched] = useState(false);

  const visibleReadyTargets = useMemo(
    () =>
      selectBatchMergeTargets(visibleClassified, {
        collisionSafeFirst: false,
      }),
    [visibleClassified],
  );
  const liveClassifiedByKey = useMemo(
    () =>
      new Map(
        (allClassified ?? visibleClassified).map((item) => [item.prKey, item]),
      ),
    [allClassified, visibleClassified],
  );
  const visibleReadyKeySignature = visibleReadyTargets
    .map((item) => item.prKey)
    .join('\n');

  const selectedReadyWatchCount = useMemo(
    () => selectBatchMergeTargets(watchSelectedTargets).length,
    [watchSelectedTargets],
  );

  useEffect(() => {
    if (decisionFilter === 'ready_to_merge' && selectedReadyWatchCount > 0) {
      setReadySelectionTouched(true);
    }
  }, [decisionFilter, selectedReadyWatchCount]);

  useEffect(() => {
    const allowed = new Set(
      visibleReadyKeySignature ? visibleReadyKeySignature.split('\n') : [],
    );
    if (decisionFilter !== 'ready_to_merge') {
      setReadySelectionTouched(false);
    }
    setReadySelectedKeys((prev) => {
      if (prev.size === 0) return prev;
      if (decisionFilter !== 'ready_to_merge') return new Set();
      let changed = false;
      const next = new Set<string>();
      for (const key of prev) {
        if (allowed.has(key)) next.add(key);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [decisionFilter, visibleReadyKeySignature]);

  const toggleReadyKey = useCallback((prKey: string) => {
    setReadySelectionTouched(true);
    setReadySelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(prKey)) next.delete(prKey);
      else next.add(prKey);
      return next;
    });
  }, []);

  const batchTargets = useMemo(() => {
    const selectedFromWatch = selectBatchMergeTargets(watchSelectedTargets, {
      collisionSafeFirst: false,
    });
    const combined: BatchMergeTarget[] = [];
    const seen = new Set<string>();
    for (const target of selectedFromWatch) {
      seen.add(target.prKey);
      combined.push(target);
    }
    if (decisionFilter === 'ready_to_merge') {
      for (const target of visibleReadyTargets) {
        if (readySelectedKeys.has(target.prKey) && !seen.has(target.prKey)) {
          seen.add(target.prKey);
          combined.push(target);
        }
      }
      if (combined.length > 0 || readySelectionTouched) return combined;
      return visibleReadyTargets;
    }
    return combined;
  }, [
    decisionFilter,
    readySelectedKeys,
    readySelectionTouched,
    visibleReadyTargets,
    watchSelectedTargets,
  ]);

  const openSingleMerge = useCallback((item: ClassifiedFleetPr) => {
    const target = toBatchMergeTarget(item);
    if (target) setDialogTargets([target]);
  }, []);

  const openBatchMerge = useCallback(() => {
    if (batchTargets.length > 0) setDialogTargets([...batchTargets]);
  }, [batchTargets]);

  const closeDialog = useCallback(
    (didMutate: boolean) => {
      setDialogTargets(null);
      if (didMutate) {
        setReadySelectedKeys(new Set());
        setReadySelectionTouched(false);
        onRefreshAfterMerge();
      }
    },
    [onRefreshAfterMerge],
  );

  const resolveRowSelection = useCallback(
    (
      classified: ClassifiedFleetPr | undefined,
      watchSelection: {
        isSelectable: (item: ClassifiedFleetPr) => boolean;
        isSelected: (item: ClassifiedFleetPr) => boolean;
        toggle: (item: ClassifiedFleetPr) => void;
      },
      formatLabel: (pr: number, repo: string) => string,
      rowDisabled: boolean,
    ) => {
      if (!classified) return undefined;
      const label = formatLabel(
        classified.prNumber,
        classified.repo ?? classified.prKey.split('#')[0] ?? '',
      );
      if (watchSelection.isSelectable(classified)) {
        return {
          checked: watchSelection.isSelected(classified),
          label,
          disabled: rowDisabled,
          onCheckedChange: () => {
            if (
              decisionFilter === 'ready_to_merge' &&
              isMergeableFleetPr(classified)
            ) {
              setReadySelectionTouched(true);
            }
            watchSelection.toggle(classified);
          },
        };
      }
      if (
        decisionFilter === 'ready_to_merge' &&
        isMergeableFleetPr(classified)
      ) {
        return {
          checked: readySelectedKeys.has(classified.prKey),
          label,
          disabled: rowDisabled,
          onCheckedChange: () => toggleReadyKey(classified.prKey),
        };
      }
      return undefined;
    },
    [decisionFilter, readySelectedKeys, toggleReadyKey],
  );

  return {
    dialogTargets,
    liveClassifiedByKey,
    disabled,
    barAction:
      batchTargets.length > 0
        ? {
            count: batchTargets.length,
            disabled,
            onOpen: openBatchMerge,
          }
        : undefined,
    resolveRowSelection,
    openSingleMerge,
    closeDialog,
    refreshAfterMerge: onRefreshAfterMerge,
  };
}
