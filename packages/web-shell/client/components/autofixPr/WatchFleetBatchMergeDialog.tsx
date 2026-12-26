/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonClient,
  DaemonSessionPrMergeMethod,
} from '@qwen-code/sdk/daemon';
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ClockIcon,
  GitMergeIcon,
  Loader2Icon,
  RotateCwIcon,
  XCircleIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { DialogShell } from '../dialogs/DialogShell';
import { Button } from '../ui/button';
import {
  createWorkspaceBatchMergeClient,
  getFleetPrBatchMergeBlockReason,
  isMergeableFleetPr,
  runWatchFleetBatchMerge,
  selectFailedBatchMergeTargets,
  type BatchMergeClient,
  type BatchMergeItemResult,
  type BatchMergeTarget,
} from './watch-fleet-batch-merge';
import {
  derivePrNumberFromKey,
  findPostMergeAffectedSiblings,
  formatCollisionSharedFilesPreview,
  orderBatchMergeTargets,
  type PostMergeAffectedSibling,
} from './watch-fleet-merge-order';
import {
  selectBatchWatchTargets,
  type ClassifiedFleetPr,
} from './watch-fleet-model';

const MERGE_METHODS: readonly DaemonSessionPrMergeMethod[] = [
  'squash',
  'merge',
  'rebase',
];

export interface WatchFleetBatchMergeDialogProps {
  targets: readonly BatchMergeTarget[] | null;
  client?: Pick<DaemonClient, 'workspaceJsonRequest'> | null;
  mergeClient?: BatchMergeClient;
  /** Latest fleet classification keyed by prKey; re-checked before every write. */
  liveClassifiedByKey?: ReadonlyMap<string, ClassifiedFleetPr>;
  onRefresh?: () => void;
  onWatchAffectedPrs?: (
    siblings: readonly PostMergeAffectedSibling[],
  ) => void | Promise<unknown>;
  /** Host-side watch eligibility (e.g. no local start in flight). */
  isWatchableSibling?: (item: ClassifiedFleetPr) => boolean;
  onClose: (didMutate: boolean) => void;
}

type DialogPhase = 'confirm' | 'running' | 'done';

function statusBadge(status: BatchMergeItemResult['status']): {
  icon: typeof ClockIcon;
  toneClass: string;
} {
  switch (status) {
    case 'running':
      return { icon: Loader2Icon, toneClass: 'text-primary' };
    case 'merged':
      return {
        icon: CheckCircle2Icon,
        toneClass: 'text-emerald-600 dark:text-emerald-400',
      };
    case 'auto_merged':
      return {
        icon: GitMergeIcon,
        toneClass: 'text-sky-600 dark:text-sky-400',
      };
    case 'failed':
      return { icon: XCircleIcon, toneClass: 'text-destructive' };
    case 'pending':
    default:
      return { icon: ClockIcon, toneClass: 'text-muted-foreground' };
  }
}

export interface WatchFleetRowMergeButtonProps {
  item: ClassifiedFleetPr | undefined;
  disabled?: boolean;
  onMerge: (item: ClassifiedFleetPr) => void;
}

export function WatchFleetRowMergeButton({
  item,
  disabled,
  onMerge,
}: WatchFleetRowMergeButtonProps) {
  const { t } = useI18n();
  if (!item || !isMergeableFleetPr(item)) return null;
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onMerge(item);
      }}
      data-testid="watch-fleet-row-merge"
    >
      <GitMergeIcon className="size-3.5" aria-hidden="true" />
      <span>{t('watchFleet.action.merge')}</span>
    </Button>
  );
}

export function WatchFleetBatchMergeDialog({
  targets,
  client,
  mergeClient,
  liveClassifiedByKey,
  onRefresh,
  onWatchAffectedPrs,
  isWatchableSibling,
  onClose,
}: WatchFleetBatchMergeDialogProps) {
  const { t } = useI18n();
  const [method, setMethod] = useState<DaemonSessionPrMergeMethod>('squash');
  const [allowAutoMergeFallback, setAllowAutoMergeFallback] = useState(false);
  const [collisionSafeFirst, setCollisionSafeFirst] = useState(true);
  const [watchDispatching, setWatchDispatching] = useState(false);
  const [phase, setPhase] = useState<DialogPhase>('confirm');
  const [results, setResults] = useState<BatchMergeItemResult[]>([]);
  const mergedTargetsRef = useRef<BatchMergeTarget[]>([]);

  const mountedRef = useRef(true);
  const runningRef = useRef(false);
  const runIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const liveClassifiedRef = useRef(liveClassifiedByKey);
  liveClassifiedRef.current = liveClassifiedByKey;

  const effectiveClient = useMemo<BatchMergeClient | null>(() => {
    if (mergeClient) return mergeClient;
    if (client) return createWorkspaceBatchMergeClient(client);
    return null;
  }, [client, mergeClient]);

  const hasCollisionTargets = useMemo(
    () =>
      (targets?.length ?? 0) > 1 &&
      Boolean(targets?.some((target) => target.collision !== undefined)),
    [targets],
  );
  const orderedTargets = useMemo(
    () =>
      targets ? orderBatchMergeTargets(targets, { collisionSafeFirst }) : [],
    [targets, collisionSafeFirst],
  );
  const displayResults = useMemo<BatchMergeItemResult[]>(
    () =>
      phase === 'confirm' || results.length !== orderedTargets.length
        ? orderedTargets.map((target) => ({ target, status: 'pending' }))
        : results,
    [orderedTargets, phase, results],
  );
  const cascadeSummary = useMemo(
    () =>
      phase === 'done'
        ? findPostMergeAffectedSiblings(
            displayResults,
            liveClassifiedByKey ? [...liveClassifiedByKey.values()] : [],
          )
        : { affectedSiblings: [] },
    [displayResults, liveClassifiedByKey, phase],
  );
  const watchableAffectedSiblings = useMemo(() => {
    const liveItems = cascadeSummary.affectedSiblings
      .map((sibling) => liveClassifiedByKey?.get(sibling.prKey))
      .filter((item): item is ClassifiedFleetPr => Boolean(item));
    const eligibleKeys = new Set(
      selectBatchWatchTargets(liveItems)
        .filter((item) => isWatchableSibling?.(item) ?? true)
        .map((item) => item.prKey),
    );
    return cascadeSummary.affectedSiblings.filter((sibling) =>
      eligibleKeys.has(sibling.prKey),
    );
  }, [
    cascadeSummary.affectedSiblings,
    isWatchableSibling,
    liveClassifiedByKey,
  ]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runIdRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      runningRef.current = false;
    };
  }, []);

  useEffect(() => {
    runIdRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    runningRef.current = false;
    setCollisionSafeFirst(true);
    setWatchDispatching(false);
    setPhase('confirm');
    setResults([]);
    mergedTargetsRef.current = [];
  }, [targets]);

  if (!targets || targets.length === 0) return null;

  const isSingle = orderedTargets.length === 1;
  const title = isSingle
    ? t('watchFleet.batchMerge.titleSingle', {
        pr: orderedTargets[0]!.prNumber,
      })
    : t('watchFleet.batchMerge.titleBatch', { count: orderedTargets.length });

  const mergedCount = displayResults.filter(
    (item) => item.status === 'merged',
  ).length;
  const autoMergedCount = displayResults.filter(
    (item) => item.status === 'auto_merged',
  ).length;
  const failedTargets = selectFailedBatchMergeTargets(displayResults);
  const failedCount = displayResults.filter(
    (item) => item.status === 'failed',
  ).length;
  const retryableCount = failedTargets.length;
  const didMutate = mergedCount > 0 || autoMergedCount > 0;

  const executeTargets = async (runTargets: readonly BatchMergeTarget[]) => {
    if (runningRef.current || !effectiveClient || runTargets.length === 0) {
      return;
    }
    const runId = ++runIdRef.current;
    runningRef.current = true;
    const controller = new AbortController();
    abortRef.current = controller;
    setPhase('running');
    const mergedTargets = new Map(
      mergedTargetsRef.current.map((target) => [target.prKey, target]),
    );
    mergedTargetsRef.current = [...mergedTargets.values()];

    const indexByKey = new Map(
      orderedTargets.map((target, idx) => [target.prKey, idx]),
    );
    const runKeySet = new Set(runTargets.map((target) => target.prKey));
    setResults((prev) => {
      const base =
        prev.length === orderedTargets.length
          ? prev
          : orderedTargets.map((target) => ({
              target,
              status: 'pending' as const,
            }));
      return base.map((item) =>
        runKeySet.has(item.target.prKey)
          ? { target: item.target, status: 'pending' }
          : item,
      );
    });

    try {
      await runWatchFleetBatchMerge(runTargets, effectiveClient, {
        method,
        allowAutoMergeFallback,
        signal: controller.signal,
        previouslyMergedTargets: mergedTargetsRef.current,
        resolveBlockingReason: (target) => {
          const liveMap = liveClassifiedRef.current;
          if (!liveMap) return undefined;
          return getFleetPrBatchMergeBlockReason(
            liveMap.get(target.prKey),
            target.expectedHeadSha,
          );
        },
        onItemUpdate: (_index, updated) => {
          if (!mountedRef.current || runIdRef.current !== runId) return;
          if (
            updated.status === 'merged' &&
            !mergedTargetsRef.current.some(
              (target) => target.prKey === updated.target.prKey,
            )
          ) {
            mergedTargetsRef.current = [
              ...mergedTargetsRef.current,
              updated.target,
            ];
          }
          const slot = indexByKey.get(updated.target.prKey);
          if (slot === undefined) return;
          setResults((prev) => {
            if (slot >= prev.length) return prev;
            const next = [...prev];
            next[slot] = updated;
            return next;
          });
        },
      });
    } finally {
      if (runIdRef.current === runId) {
        runningRef.current = false;
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        if (mountedRef.current) {
          setPhase('done');
        }
      }
    }
  };

  const handleConfirm = () => {
    void executeTargets(orderedTargets);
  };

  const handleRetryFailed = () => {
    void executeTargets(failedTargets);
  };

  const handleStopRemaining = () => {
    abortRef.current?.abort();
  };

  const handleClose = () => {
    if (phase === 'running') return;
    onClose(didMutate);
  };

  const handleRefreshAffected = () => {
    if (onRefresh) onRefresh();
    else onClose(didMutate);
  };

  const handleWatchAffected = async () => {
    if (
      !onWatchAffectedPrs ||
      watchDispatching ||
      watchableAffectedSiblings.length === 0
    ) {
      return;
    }
    setWatchDispatching(true);
    try {
      await onWatchAffectedPrs(watchableAffectedSiblings);
    } catch {
      // Caller surfaces watch-start failures through fleet notices.
    } finally {
      if (mountedRef.current) setWatchDispatching(false);
    }
  };

  return (
    <DialogShell
      title={title}
      subtitle={t('watchFleet.batchMerge.description')}
      onClose={handleClose}
      dismissible={phase !== 'running'}
      aria-busy={phase === 'running'}
      size="md"
    >
      <div
        className="flex flex-col gap-3"
        data-testid="watch-fleet-batch-merge-dialog"
      >
        {!effectiveClient && (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            <AlertTriangleIcon className="size-4 shrink-0" aria-hidden="true" />
            <span>{t('watchFleet.batchMerge.unavailable')}</span>
          </div>
        )}

        <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/30 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">
              {t('watchFleet.batchMerge.methodLabel')}
            </span>
            <div
              className="flex flex-wrap gap-1.5"
              role="radiogroup"
              aria-label={t('watchFleet.batchMerge.methodLabel')}
            >
              {MERGE_METHODS.map((option) => (
                <Button
                  key={option}
                  type="button"
                  size="sm"
                  role="radio"
                  aria-checked={method === option}
                  variant={method === option ? 'default' : 'outline'}
                  disabled={phase === 'running'}
                  onClick={() => setMethod(option)}
                  data-testid={`batch-merge-method-${option}`}
                >
                  {t(`watchFleet.batchMerge.method.${option}`)}
                </Button>
              ))}
            </div>
          </div>

          <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
            <input
              type="checkbox"
              checked={allowAutoMergeFallback}
              disabled={phase === 'running'}
              onChange={(event) =>
                setAllowAutoMergeFallback(event.target.checked)
              }
              data-testid="batch-merge-auto-fallback"
            />
            <span>{t('watchFleet.batchMerge.autoMergeFallback')}</span>
          </label>

          {hasCollisionTargets && (
            <label className="flex cursor-pointer items-center gap-2 text-xs text-foreground">
              <input
                type="checkbox"
                checked={collisionSafeFirst}
                disabled={phase !== 'confirm'}
                onChange={(event) =>
                  setCollisionSafeFirst(event.target.checked)
                }
                data-testid="batch-merge-collision-safe-first"
              />
              <span>{t('watchFleet.batchMerge.collisionSafeFirst')}</span>
            </label>
          )}
        </div>

        {phase !== 'confirm' && (
          <div
            role="status"
            aria-live="polite"
            className="text-xs font-medium text-muted-foreground"
            data-testid="batch-merge-summary"
          >
            {t('watchFleet.batchMerge.summary', {
              merged: mergedCount,
              autoMerged: autoMergedCount,
              failed: failedCount,
              total: displayResults.length,
            })}
          </div>
        )}

        {phase === 'done' && cascadeSummary.affectedSiblings.length > 0 && (
          <div
            className="flex flex-col gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs"
            data-testid="batch-merge-cascade-card"
          >
            <div className="flex items-center gap-1.5 font-medium text-amber-800 dark:text-amber-300">
              <AlertTriangleIcon
                className="size-3.5 shrink-0"
                aria-hidden="true"
              />
              <span>
                {t('watchFleet.batchMerge.cascadeTitle', {
                  count: cascadeSummary.affectedSiblings.length,
                })}
              </span>
            </div>
            <ul className="flex flex-col gap-1 text-foreground">
              {cascadeSummary.affectedSiblings.map((sibling) => {
                const filePreview = formatCollisionSharedFilesPreview(
                  sibling.sharedFiles,
                  sibling.sharedFileCount,
                );
                return (
                  <li
                    key={sibling.prKey}
                    className="truncate"
                    data-testid={`batch-merge-cascade-sibling-${sibling.prNumber}`}
                  >
                    <span className="font-medium">
                      {sibling.repo
                        ? `${sibling.repo}#${sibling.prNumber}`
                        : `#${sibling.prNumber}`}
                    </span>
                    {filePreview ? (
                      <span className="text-muted-foreground">
                        {` · ${filePreview}`}
                      </span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={handleRefreshAffected}
                data-testid="batch-merge-cascade-refresh"
              >
                <RotateCwIcon className="size-3.5" aria-hidden="true" />
                <span>{t('watchFleet.batchMerge.cascadeRefresh')}</span>
              </Button>
              {onWatchAffectedPrs && watchableAffectedSiblings.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={watchDispatching}
                  onClick={() => void handleWatchAffected()}
                  data-testid="batch-merge-cascade-watch"
                >
                  <span>
                    {t('watchFleet.batchMerge.cascadeWatch', {
                      count: watchableAffectedSiblings.length,
                    })}
                  </span>
                </Button>
              )}
            </div>
          </div>
        )}

        <ul
          className="flex max-h-56 flex-col gap-2 overflow-y-auto"
          data-testid="batch-merge-list"
        >
          {displayResults.map((item) => {
            const badge = statusBadge(item.status);
            const StatusIcon = badge.icon;
            return (
              <li
                key={item.target.prKey}
                className="flex flex-col gap-1 rounded-md border border-border bg-background px-3 py-2"
                data-testid={`batch-merge-item-${item.target.prNumber}`}
                data-status={item.status}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-semibold text-foreground">
                      {item.target.repo
                        ? `${item.target.repo}#${item.target.prNumber}`
                        : `#${item.target.prNumber}`}
                      {item.target.title ? ` · ${item.target.title}` : ''}
                    </div>
                    <div className="truncate text-xs text-muted-foreground">
                      {item.target.workspaceCwd}
                      {item.target.expectedHeadSha
                        ? ` · ${item.target.expectedHeadSha.slice(0, 7)}`
                        : ''}
                    </div>
                  </div>
                  <span
                    className={`inline-flex shrink-0 items-center gap-1 text-xs font-medium ${badge.toneClass}`}
                    data-testid={`batch-merge-status-${item.target.prNumber}`}
                  >
                    <StatusIcon
                      className={`size-3.5${item.status === 'running' ? ' animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                    <span>
                      {t(`watchFleet.batchMerge.status.${item.status}`)}
                    </span>
                  </span>
                </div>
                {item.target.collision && (
                  <div
                    className="flex items-center gap-1 text-xs text-amber-700 dark:text-amber-400"
                    data-testid={`batch-merge-collision-${item.target.prNumber}`}
                  >
                    <AlertTriangleIcon
                      className="size-3 shrink-0"
                      aria-hidden="true"
                    />
                    <span className="truncate">
                      {t('watchFleet.batchMerge.collisionBadge', {
                        prs: item.target.collision.collisionSize,
                        files: formatCollisionSharedFilesPreview(
                          item.target.collision.sharedFiles,
                          item.target.collision.sharedFileCount,
                        ),
                      })}
                    </span>
                  </div>
                )}
                {item.reason && (
                  <div
                    className="text-xs text-destructive"
                    data-testid={`batch-merge-reason-${item.target.prNumber}`}
                  >
                    {item.reason}
                  </div>
                )}
                {item.affectedByMergedPrKey && (
                  <div
                    className="text-xs text-amber-700 dark:text-amber-400"
                    data-testid={`batch-merge-cascade-cause-${item.target.prNumber}`}
                  >
                    {t('watchFleet.batchMerge.affectedByMerged', {
                      pr:
                        derivePrNumberFromKey(item.affectedByMergedPrKey) ??
                        item.affectedByMergedPrKey,
                    })}
                  </div>
                )}
              </li>
            );
          })}
        </ul>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
          {phase === 'confirm' && (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={handleClose}
                data-testid="batch-merge-cancel"
              >
                {t('sidebar.sessionPrActionCancel')}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={!effectiveClient}
                onClick={handleConfirm}
                data-testid="batch-merge-confirm"
              >
                <GitMergeIcon className="size-4" aria-hidden="true" />
                <span>
                  {isSingle
                    ? t('watchFleet.batchMerge.confirmSingle')
                    : t('watchFleet.batchMerge.confirmBatch', {
                        count: targets.length,
                      })}
                </span>
              </Button>
            </>
          )}
          {phase === 'running' && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleStopRemaining}
              data-testid="batch-merge-stop"
            >
              {t('watchFleet.batchMerge.stopRemaining')}
            </Button>
          )}
          {phase === 'done' && (
            <>
              {retryableCount > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!effectiveClient}
                  onClick={handleRetryFailed}
                  data-testid="batch-merge-retry-failed"
                >
                  <RotateCwIcon className="size-4" aria-hidden="true" />
                  <span>
                    {t('watchFleet.batchMerge.retryFailed', {
                      count: retryableCount,
                    })}
                  </span>
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                onClick={handleClose}
                data-testid="batch-merge-close"
              >
                {t('dialog.close')}
              </Button>
            </>
          )}
        </div>
      </div>
    </DialogShell>
  );
}
