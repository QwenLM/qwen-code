/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  ClockIcon,
  EyeIcon,
  GitMergeIcon,
  LockIcon,
  PauseIcon,
  PlayIcon,
  ShieldCheckIcon,
  SparklesIcon,
  WrenchIcon,
  XIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import type { AutofixPrFleetNotice } from './AutofixPrContext';
import { AutofixPrSelectionCheckbox } from './AutofixPrSelectionCheckbox';
import type {
  AutofixPrFleetSnapshot,
  ClassifiedFleetPr,
  WatchFleetBucketCounts,
  WatchFleetFilter,
  WatchFleetMode,
  WatchFleetPreferences,
} from './watch-fleet-model';
import styles from './AutofixPrFleetBar.module.css';

export interface AutofixPrFleetSelectionControls {
  selectedCount: number;
  selectableCount: number;
  allSelected: boolean;
  partiallySelected: boolean;
  failedCount: number;
  onToggleAll: () => void;
  onClearSelection: () => void;
  onStartSelected: () => void;
  onRetryFailed: () => void;
}

export interface AutofixPrFleetBatchMergeAction {
  count: number;
  disabled?: boolean;
  onOpen: () => void;
}

export interface AutofixPrFleetBarProps {
  counts: WatchFleetBucketCounts;
  activeFilter: WatchFleetFilter;
  onFilterChange: (filter: WatchFleetFilter) => void;
  batchTargetCount: number;
  onWatchAll: () => void;
  selection?: AutofixPrFleetSelectionControls;
  batchMerge?: AutofixPrFleetBatchMergeAction;
  preferences: WatchFleetPreferences;
  onModeChange: (mode: WatchFleetMode) => void;
  onAuditOnStartChange: (enabled: boolean) => void;
  onStrictChange: (enabled: boolean) => void;
  fleetSnapshot: AutofixPrFleetSnapshot | null;
  fleetApiAvailable: boolean;
  fleetMutationAvailable: boolean;
  directStartAvailable: boolean;
  busyAction: 'pause' | 'resume' | 'batch' | null;
  batchProgress: { completed: number; total: number } | null;
  onPauseAll: () => void;
  onResumeAll: () => void;
  notice: AutofixPrFleetNotice | null;
  onDismissNotice: () => void;
}

const AUDIT_TRIGGER_NOTICE_KEY = {
  started: 'watchFleet.audit.notice.started',
  queued: 'watchFleet.audit.notice.queued',
  already_running: 'watchFleet.audit.notice.alreadyRunning',
  already_clean: 'watchFleet.audit.notice.alreadyClean',
} as const;

type HorizontalScrollFade = 'none' | 'start' | 'end' | 'both';

function computeHorizontalScrollFade(el: HTMLElement): HorizontalScrollFade {
  const maxScroll = el.scrollWidth - el.clientWidth;
  if (maxScroll <= 1) return 'none';
  const offset = Math.abs(el.scrollLeft);
  const hasStart = offset > 1;
  const hasEnd = offset < maxScroll - 1;
  if (hasStart && hasEnd) return 'both';
  if (hasStart) return 'start';
  if (hasEnd) return 'end';
  return 'none';
}

export function AutofixPrFleetBar({
  counts,
  activeFilter,
  onFilterChange,
  batchTargetCount,
  onWatchAll,
  selection,
  batchMerge,
  preferences,
  onModeChange,
  onAuditOnStartChange,
  onStrictChange,
  fleetSnapshot,
  fleetApiAvailable,
  fleetMutationAvailable,
  directStartAvailable,
  busyAction,
  batchProgress,
  onPauseAll,
  onResumeAll,
  notice,
  onDismissNotice,
}: AutofixPrFleetBarProps) {
  const { t, language } = useI18n();
  const strictHintId = useId();
  const filterGroupRef = useRef<HTMLDivElement | null>(null);
  const [filterScrollFade, setFilterScrollFade] =
    useState<HorizontalScrollFade>('none');
  const isBatchBusy = busyAction === 'batch';
  const isPauseBusy = busyAction === 'pause';
  const isResumeBusy = busyAction === 'resume';
  const anyBusy = busyAction !== null;
  const strictAvailable =
    directStartAvailable && fleetSnapshot?.strictSupported === true;
  const showStrictControl = strictAvailable || preferences.strict === true;
  const showPauseControl = fleetApiAvailable && fleetMutationAvailable;
  const controlColumnCount =
    1 + (showStrictControl ? 1 : 0) + (showPauseControl ? 1 : 0);
  const paused = fleetSnapshot?.paused === true;
  const preferenceTitle = directStartAvailable
    ? null
    : t('watchFleet.mode.directStartUnavailableHint');

  const updateFilterScrollFade = useCallback(() => {
    const el = filterGroupRef.current;
    if (!el) return;
    const next = computeHorizontalScrollFade(el);
    setFilterScrollFade((prev) => (prev === next ? prev : next));
  }, []);

  useEffect(() => {
    const el = filterGroupRef.current;
    if (!el) return;
    updateFilterScrollFade();
    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => updateFilterScrollFade())
        : null;
    observer?.observe(el);
    window.addEventListener('resize', updateFilterScrollFade);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', updateFilterScrollFade);
    };
  }, [
    updateFilterScrollFade,
    language,
    counts.all,
    counts.readyToMerge,
    counts.needsHuman,
    counts.auditing,
    counts.active,
    counts.unwatched,
  ]);

  const filters: Array<{
    id: WatchFleetFilter;
    label: string;
    count: number;
    toneClass?: string;
    icon?: typeof CheckCircle2Icon;
  }> = [
    {
      id: 'all',
      label: t('watchFleet.filter.all'),
      count: counts.all,
    },
    {
      id: 'ready_to_merge',
      label: t('watchFleet.filter.readyToMerge'),
      count: counts.readyToMerge,
      toneClass: styles.filterReady,
      icon: CheckCircle2Icon,
    },
    {
      id: 'needs_human',
      label: t('watchFleet.filter.needsHuman'),
      count: counts.needsHuman,
      toneClass: styles.filterAttention,
      icon: AlertTriangleIcon,
    },
    {
      id: 'auditing',
      label: t('watchFleet.filter.auditing'),
      count: counts.auditing,
      icon: ShieldCheckIcon,
    },
    {
      id: 'active',
      label: t('watchFleet.filter.active'),
      count: counts.active,
      icon: EyeIcon,
    },
    {
      id: 'unwatched',
      label: t('watchFleet.filter.unwatched'),
      count: counts.unwatched,
    },
  ];

  const watchAllLabel =
    isBatchBusy && batchProgress
      ? t('watchFleet.action.watchAllRunning', {
          completed: batchProgress.completed,
          total: batchProgress.total,
        })
      : batchTargetCount > 0
        ? t('watchFleet.action.watchAll', { count: batchTargetCount })
        : counts.unwatched > 0
          ? t('watchFleet.action.watchAllUnavailable')
          : t('watchFleet.action.watchAllEmpty');

  const noticeText = (() => {
    if (!notice) return null;
    switch (notice.kind) {
      case 'batch_started':
        return notice.queued > 0
          ? t('watchFleet.notice.batchStartedWithQueue', {
              started: notice.started,
              queued: notice.queued,
            })
          : t('watchFleet.notice.batchStarted', { started: notice.started });
      case 'batch_degraded':
        return t('watchFleet.notice.batchDegraded', {
          started: notice.started,
          total: notice.total,
        });
      case 'batch_partial_failure':
        return t('watchFleet.notice.batchPartialFailure', {
          started: notice.started,
          total: notice.total,
          failed: notice.failed.length,
        });
      case 'single_degraded':
        return t('watchFleet.notice.singleDegraded', { pr: notice.prNumber });
      case 'paused':
        return t('watchFleet.notice.paused');
      case 'resumed':
        return t('watchFleet.notice.resumed');
      case 'control_unsupported':
        return t('watchFleet.notice.controlUnsupported');
      case 'audit_triggered':
        return t(AUDIT_TRIGGER_NOTICE_KEY[notice.status]);
      case 'error':
        return t('watchFleet.notice.fleetActionFailed', {
          error: notice.message,
        });
    }
  })();

  const noticeClass =
    notice?.kind === 'error' || notice?.kind === 'batch_partial_failure'
      ? `${styles.notice} ${styles.noticeError}`
      : notice?.kind === 'batch_degraded' || notice?.kind === 'single_degraded'
        ? `${styles.notice} ${styles.noticeWarning}`
        : styles.notice;

  return (
    <section
      className={styles.fleetBar}
      aria-label={t('watchFleet.regionLabel')}
      data-testid="autofix-pr-fleet-bar"
    >
      <div className={styles.topRow}>
        <div
          ref={filterGroupRef}
          className={styles.filterGroup}
          role="group"
          aria-label={t('watchFleet.filterLabel')}
          data-scroll-fade={filterScrollFade}
          onScroll={updateFilterScrollFade}
        >
          {filters.map(({ id, label, count, toneClass, icon: Icon }) => {
            const active = activeFilter === id;
            return (
              <button
                key={id}
                type="button"
                className={`${styles.filterChip}${toneClass ? ` ${toneClass}` : ''}${active ? ` ${styles.filterChipActive}` : ''}`}
                aria-pressed={active}
                data-testid={`watch-fleet-filter-${id}`}
                onClick={() => onFilterChange(id)}
              >
                {Icon && <Icon size={14} aria-hidden="true" />}
                <span>{label}</span>
                <span className={styles.countPill}>{count}</span>
              </button>
            );
          })}
        </div>

        {fleetApiAvailable && fleetSnapshot && (
          <div
            className={styles.queueCluster}
            data-testid="watch-fleet-queue-status"
          >
            <span className={styles.queueBadge}>
              <ClockIcon size={13} aria-hidden="true" />
              <span>
                {t('watchFleet.queue.status', {
                  running: fleetSnapshot.running,
                  max: fleetSnapshot.maxConcurrent,
                  queued: fleetSnapshot.queued,
                })}
              </span>
            </span>
            {(fleetSnapshot.auditing?.length ?? 0) > 0 && (
              <span
                className={styles.queueBadge}
                data-testid="watch-fleet-auditing-count"
              >
                <ShieldCheckIcon size={13} aria-hidden="true" />
                <span>
                  {t('watchFleet.queue.auditing', {
                    count: fleetSnapshot.auditing!.length,
                  })}
                </span>
              </span>
            )}
            {paused && (
              <span
                className={`${styles.queueBadge} ${styles.pausedBadge}`}
                data-testid="watch-fleet-paused-badge"
              >
                <PauseIcon size={12} aria-hidden="true" />
                <span>{t('watchFleet.queue.paused')}</span>
              </span>
            )}
          </div>
        )}
      </div>

      {selection && (
        <div
          className={styles.selectionRow}
          role="group"
          aria-label={t('watchFleet.selection.actionsLabel')}
          data-testid="watch-fleet-selection"
        >
          <div className={styles.selectionSummary}>
            <AutofixPrSelectionCheckbox
              checked={selection.allSelected}
              indeterminate={selection.partiallySelected}
              disabled={anyBusy || selection.selectableCount === 0}
              ariaLabel={t('watchFleet.selection.selectAll', {
                count: selection.selectableCount,
              })}
              testId="watch-fleet-select-all"
              onToggle={selection.onToggleAll}
            >
              {t('watchFleet.selection.selectAll', {
                count: selection.selectableCount,
              })}
            </AutofixPrSelectionCheckbox>
            <span
              className={styles.selectionCount}
              data-testid="watch-fleet-selection-count"
            >
              {t('watchFleet.selection.selectedCount', {
                selected: selection.selectedCount,
                total: selection.selectableCount,
              })}
            </span>
          </div>
          <Button
            type="button"
            size="sm"
            className={`${styles.touchControl} ${styles.primaryAction}`}
            disabled={
              anyBusy ||
              paused ||
              selection.selectedCount === 0 ||
              (preferences.strict && !strictAvailable)
            }
            onClick={selection.onStartSelected}
            data-testid="watch-fleet-start-selected"
          >
            <SparklesIcon className="size-3.5" aria-hidden="true" />
            <span>
              {isBatchBusy && batchProgress
                ? t('watchFleet.action.watchAllRunning', {
                    completed: batchProgress.completed,
                    total: batchProgress.total,
                  })
                : t('watchFleet.selection.startSelected', {
                    count: selection.selectedCount,
                  })}
            </span>
          </Button>
          {selection.selectedCount > 0 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={styles.touchControl}
              disabled={anyBusy}
              onClick={selection.onClearSelection}
              data-testid="watch-fleet-clear-selection"
            >
              <span>{t('watchFleet.selection.clear')}</span>
            </Button>
          )}
          {selection.failedCount > 0 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={styles.touchControl}
              disabled={
                anyBusy || paused || (preferences.strict && !strictAvailable)
              }
              onClick={selection.onRetryFailed}
              data-testid="watch-fleet-retry-failed"
            >
              <span>
                {t('watchFleet.selection.retryFailed', {
                  count: selection.failedCount,
                })}
              </span>
            </Button>
          )}
          {batchMerge && batchMerge.count > 0 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={styles.touchControl}
              disabled={anyBusy || batchMerge.disabled === true}
              onClick={batchMerge.onOpen}
              data-testid="watch-fleet-batch-merge"
            >
              <GitMergeIcon className="size-3.5" aria-hidden="true" />
              <span>
                {t('watchFleet.batchMerge.action', { count: batchMerge.count })}
              </span>
            </Button>
          )}
        </div>
      )}

      <div
        className={styles.controlsRow}
        data-control-columns={String(controlColumnCount)}
      >
        {!selection && (
          <Button
            type="button"
            size="sm"
            className={`${styles.touchControl} ${styles.primaryAction}`}
            disabled={
              anyBusy ||
              paused ||
              batchTargetCount === 0 ||
              (preferences.strict && !strictAvailable)
            }
            onClick={onWatchAll}
            data-testid="watch-fleet-watch-all"
          >
            <SparklesIcon className="size-3.5" aria-hidden="true" />
            <span>{watchAllLabel}</span>
          </Button>
        )}
        {!selection && batchMerge && batchMerge.count > 0 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={styles.touchControl}
            disabled={anyBusy || batchMerge.disabled === true}
            onClick={batchMerge.onOpen}
            data-testid="watch-fleet-batch-merge"
          >
            <GitMergeIcon className="size-4" aria-hidden="true" />
            <span>
              {t('watchFleet.batchMerge.action', { count: batchMerge.count })}
            </span>
          </Button>
        )}

        <div
          className={styles.modeSegment}
          role="radiogroup"
          aria-label={t('watchFleet.mode.label')}
          data-testid="watch-fleet-mode-toggle"
        >
          <button
            type="button"
            role="radio"
            aria-checked={preferences.mode === 'auto'}
            disabled={!directStartAvailable}
            title={preferenceTitle ?? t('watchFleet.mode.autoHint')}
            className={`${styles.modeOption}${preferences.mode === 'auto' ? ` ${styles.modeOptionActive}` : ''}`}
            data-testid="watch-fleet-mode-auto"
            onClick={() => onModeChange('auto')}
          >
            {t('watchFleet.mode.auto')}
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={preferences.mode === 'ask'}
            disabled={!directStartAvailable}
            title={preferenceTitle ?? t('watchFleet.mode.askHint')}
            className={`${styles.modeOption}${preferences.mode === 'ask' ? ` ${styles.modeOptionActive}` : ''}`}
            data-testid="watch-fleet-mode-ask"
            onClick={() => onModeChange('ask')}
          >
            {t('watchFleet.mode.ask')}
          </button>
        </div>

        <Button
          type="button"
          size="sm"
          variant="outline"
          className={`${styles.touchControl} ${styles.controlButton}${preferences.auditOnStart ? ` ${styles.controlButtonActive}` : ''}`}
          aria-pressed={preferences.auditOnStart}
          disabled={!directStartAvailable}
          title={preferenceTitle ?? t('watchFleet.option.auditOnStartHint')}
          data-testid="watch-fleet-audit-toggle"
          onClick={() => onAuditOnStartChange(!preferences.auditOnStart)}
        >
          <ShieldCheckIcon className="size-3.5" aria-hidden="true" />
          <span>{t('watchFleet.option.auditOnStart')}</span>
        </Button>

        {showStrictControl && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={`${styles.touchControl} ${styles.controlButton}${preferences.strict ? ` ${styles.controlButtonActive}` : ''}`}
            aria-pressed={preferences.strict === true}
            aria-describedby={!strictAvailable ? strictHintId : undefined}
            disabled={isBatchBusy}
            title={t(
              strictAvailable
                ? 'watchFleet.option.strictHint'
                : 'watchFleet.option.strictUnavailable',
            )}
            data-testid="watch-fleet-strict-toggle"
            onClick={() => onStrictChange(!preferences.strict)}
          >
            <LockIcon className="size-3.5" aria-hidden="true" />
            <span>{t('watchFleet.option.strict')}</span>
          </Button>
        )}

        {showPauseControl && (
          <Button
            type="button"
            size="sm"
            variant={paused ? 'default' : 'outline'}
            className={`${styles.touchControl} ${styles.controlButton}`}
            disabled={anyBusy}
            onClick={paused ? onResumeAll : onPauseAll}
            data-testid="watch-fleet-pause-resume"
          >
            {paused ? (
              <PlayIcon className="size-3.5" aria-hidden="true" />
            ) : (
              <PauseIcon className="size-3.5" aria-hidden="true" />
            )}
            <span>
              {paused
                ? isResumeBusy
                  ? t('watchFleet.action.resuming')
                  : t('watchFleet.action.resumeAll')
                : isPauseBusy
                  ? t('watchFleet.action.pausing')
                  : t('watchFleet.action.pauseAll')}
            </span>
          </Button>
        )}
      </div>

      {preferences.strict && !strictAvailable && (
        <p
          id={strictHintId}
          role="status"
          className={styles.controlHint}
          data-testid="watch-fleet-strict-unavailable"
        >
          {t('watchFleet.option.strictUnavailable')}
        </p>
      )}

      <div
        role="status"
        aria-live="polite"
        className={noticeText ? noticeClass : undefined}
        data-testid="watch-fleet-notice"
      >
        {noticeText && (
          <>
            <div className={styles.noticeBody}>
              <span>{noticeText}</span>
              {notice?.kind === 'batch_partial_failure' &&
                notice.failed.length > 0 && (
                  <ul
                    className={styles.noticeDetails}
                    data-testid="watch-fleet-notice-failures"
                  >
                    {notice.failed.map((failure) => (
                      <li key={`${failure.prNumber}:${failure.prUrl}`}>
                        {t('watchFleet.notice.batchFailureLine', {
                          pr: failure.prNumber,
                          error: failure.paused
                            ? t('autofixPrWatches.fleetPaused')
                            : failure.error,
                        })}
                      </li>
                    ))}
                  </ul>
                )}
            </div>
            <button
              type="button"
              className={styles.noticeDismiss}
              aria-label={t('watchFleet.notice.dismiss')}
              onClick={onDismissNotice}
            >
              <XIcon size={15} aria-hidden="true" />
            </button>
          </>
        )}
      </div>
    </section>
  );
}

/**
 * Non-hover semantic status badges for a classified open PR card.
 */
export function WatchFleetPrBadges({ item }: { item: ClassifiedFleetPr }) {
  const { t } = useI18n();
  const fleetReason = item.fleetItem?.reason;
  const health = item.watchEntry?.watch.health;
  const healthLabel = health
    ? t(`autofixPrWatches.health.${health}`)
    : undefined;
  const attentionHealthLabel =
    health === 'stalled' ||
    health === 'degraded' ||
    health === 'paused' ||
    health === 'needs_human'
      ? healthLabel
      : undefined;
  return (
    <div
      className={styles.badgeRow}
      data-testid="watch-fleet-pr-badges"
      data-fleet-bucket={item.bucket}
    >
      {item.bucket === 'ready_to_merge' && (
        <span
          className={`${styles.statusBadge} ${styles.badgeReady}`}
          data-fleet-badge="ready-to-merge"
        >
          <CheckCircle2Icon size={12} aria-hidden="true" />
          <span>{t('watchFleet.badge.readyToMerge')}</span>
        </span>
      )}
      {item.bucket === 'needs_human' && (
        <span
          className={`${styles.statusBadge} ${styles.badgeAttention}`}
          data-fleet-badge="needs-human"
        >
          <AlertTriangleIcon size={12} aria-hidden="true" />
          <span>
            {item.needsHumanCount > 0
              ? t('watchFleet.badge.needsHumanCount', {
                  count: item.needsHumanCount,
                })
              : (attentionHealthLabel ?? t('watchFleet.badge.needsHuman'))}
          </span>
        </span>
      )}
      {item.hasConflict && (
        <span
          className={`${styles.statusBadge} ${styles.badgeDanger}`}
          data-fleet-badge="conflict"
        >
          {t('watchFleet.badge.conflict')}
        </span>
      )}
      {item.hasFailingVerification && (
        <span
          className={`${styles.statusBadge} ${styles.badgeDanger}`}
          data-fleet-badge="verification-failed"
          data-testid="watch-fleet-badge-verification-failed"
        >
          <AlertTriangleIcon size={12} aria-hidden="true" />
          <span>{t('watchFleet.badge.verificationFailed')}</span>
        </span>
      )}
      {item.fleetState === 'blocked' && (
        <span
          className={`${styles.statusBadge} ${styles.badgeDanger}`}
          data-fleet-badge="blocked"
          title={fleetReason}
          aria-label={
            fleetReason
              ? `${t('watchFleet.badge.blocked')}: ${fleetReason}`
              : undefined
          }
        >
          {t('watchFleet.badge.blocked')}
        </span>
      )}
      {item.fleetState === 'failed' && (
        <span
          className={`${styles.statusBadge} ${styles.badgeDanger}`}
          data-fleet-badge="failed"
          title={fleetReason}
          aria-label={
            fleetReason
              ? `${t('watchFleet.badge.failed')}: ${fleetReason}`
              : undefined
          }
        >
          {t('watchFleet.badge.failed')}
        </span>
      )}
      {item.bucket === 'fixing' && (
        <span
          className={`${styles.statusBadge} ${styles.badgeRunning}`}
          data-fleet-badge="fixing"
        >
          <WrenchIcon size={12} aria-hidden="true" />
          <span>{t('watchFleet.badge.fixing')}</span>
        </span>
      )}
      {item.bucket === 'auditing' && (
        <span
          className={`${styles.statusBadge} ${styles.badgeRunning}`}
          data-fleet-badge="auditing"
        >
          <ShieldCheckIcon size={12} aria-hidden="true" />
          <span>{t('watchFleet.badge.auditing')}</span>
        </span>
      )}
      {item.bucket === 'queued' && (
        <span
          className={`${styles.statusBadge} ${styles.badgeQueued}`}
          data-fleet-badge="queued"
        >
          <ClockIcon size={12} aria-hidden="true" />
          <span>
            {item.pendingStart && !item.isQueued
              ? t('watchFleet.badge.starting')
              : item.queuePosition
                ? t('watchFleet.badge.queuedPosition', {
                    position: item.queuePosition,
                  })
                : t('watchFleet.badge.queued')}
          </span>
        </span>
      )}
      {item.bucket === 'watching' && (
        <span
          className={`${styles.statusBadge} ${styles.badgeReady}`}
          data-fleet-badge="watching"
        >
          <EyeIcon size={12} aria-hidden="true" />
          <span>{healthLabel ?? t('watchFleet.badge.watching')}</span>
        </span>
      )}
      {item.bucket === 'unwatched' && (
        <span className={styles.statusBadge} data-fleet-badge="unwatched">
          {t('watchFleet.badge.unwatched')}
        </span>
      )}
      {(item.isActivelyWatched || item.isQueued) && item.isAutonomous && (
        <span
          className={`${styles.statusBadge} ${styles.badgeAuto}`}
          data-fleet-badge="auto"
        >
          {t('watchFleet.badge.auto')}
        </span>
      )}
    </div>
  );
}
