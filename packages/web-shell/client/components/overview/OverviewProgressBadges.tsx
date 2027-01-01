/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AlertCircleIcon,
  CircleHelpIcon,
  CircleIcon,
  Clock3Icon,
  CpuIcon,
  GitMergeIcon,
  GitPullRequestIcon,
  LayersIcon,
  ListTreeIcon,
  ShieldQuestionIcon,
} from 'lucide-react';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import { formatRetryStatusLabel } from '../sidebar/retry-status-label';
import { RunningRingIcon } from '../ui/running-ring';
import styles from '../SessionOverviewPanel.module.css';
import {
  isRetryingCard,
  type OverviewChildAggregate,
  type OverviewGroupKind,
  type OverviewPrSummary,
  type SessionCard,
} from './overview-model';

type Translate = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

function cx(...classes: Array<string | false | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

export function formatPrSummaryLabel(
  summary: OverviewPrSummary,
  t: Translate,
): string {
  switch (summary.kind) {
    case 'conflict':
      return t('sessionsOverview.progress.prConflict');
    case 'failingCi':
      return t('sessionsOverview.progress.prFailingCi', {
        count: summary.count ?? 1,
      });
    case 'failingVerification':
      return t('sessionsOverview.progress.prFailingVerification');
    case 'changesRequested':
      return t('sessionsOverview.progress.prChangesRequested');
    case 'unresolvedThreads':
      return t('sessionsOverview.progress.prUnresolvedThreads', {
        count: summary.count ?? 1,
      });
    case 'behind':
      return t('sessionsOverview.progress.prBehind');
    case 'mergeBlocked':
      return t('sessionsOverview.progress.prBlocked');
    case 'mergeReady':
      return t('sessionsOverview.progress.prReady');
    case 'pendingCi':
      return t('sessionsOverview.progress.prPendingCi');
    case 'merged':
      return t('sessionsOverview.progress.prMerged');
  }
}

function prSummaryToneClass(summary: OverviewPrSummary): string {
  switch (summary.kind) {
    case 'conflict':
    case 'failingCi':
    case 'failingVerification':
    case 'changesRequested':
      return styles.progressPillError;
    case 'unresolvedThreads':
    case 'behind':
    case 'mergeBlocked':
      return styles.progressPillWarning;
    case 'mergeReady':
    case 'merged':
      return styles.progressPillSuccess;
    case 'pendingCi':
      return styles.progressPillMuted;
  }
}

export function OverviewRowStatusCue({
  card,
  t,
}: {
  card: SessionCard;
  t: Translate;
}) {
  if (card.status === 'idle') return null;
  const retrying = isRetryingCard(card);
  const retryLabel =
    retrying && card.retryStatus
      ? formatRetryStatusLabel(card.retryStatus, t)
      : undefined;
  return (
    <span
      className={cx(
        'inline-flex shrink-0',
        card.status === 'error' ? styles.errorText : styles.attention,
      )}
      data-web-shell-session-status-cue={retrying ? 'retrying' : card.status}
      aria-hidden="true"
      title={
        retrying && retryLabel
          ? retryLabel
          : t(`sessionsOverview.status.${card.status}`)
      }
    >
      {retrying ? (
        <span className={styles.retryingDot} aria-hidden="true" />
      ) : card.status === 'running' ? (
        <RunningRingIcon className="size-3 shrink-0 text-muted-foreground" />
      ) : card.status === 'needsApproval' ? (
        <ShieldQuestionIcon className="size-3.5" aria-hidden="true" />
      ) : card.status === 'error' ? (
        <AlertCircleIcon className="size-3.5" aria-hidden="true" />
      ) : (
        <CircleHelpIcon className="size-3.5" aria-hidden="true" />
      )}
    </span>
  );
}

export function OverviewStatusCell({
  card,
  t,
}: {
  card: SessionCard;
  t: Translate;
}) {
  const { status, pendingPromptCount, hasRunningBackgroundTasks, prSummary } =
    card;
  const retrying = isRetryingCard(card);
  const retryLabel =
    retrying && card.retryStatus
      ? formatRetryStatusLabel(card.retryStatus, t)
      : undefined;
  const statusKey = retrying ? 'retrying' : status;
  const StatusIcon =
    status === 'needsApproval'
      ? ShieldQuestionIcon
      : status === 'askUserQuestion'
        ? CircleHelpIcon
        : status === 'error'
          ? AlertCircleIcon
          : CircleIcon;
  const hasSecondaryPills =
    pendingPromptCount > 0 || hasRunningBackgroundTasks || Boolean(prSummary);

  const primaryLine = (
    <span
      className={cx(
        'inline-flex max-w-full items-center gap-1.5 truncate text-xs',
        (retrying ||
          status === 'needsApproval' ||
          status === 'askUserQuestion') &&
          styles.attention,
        status === 'error' && styles.errorText,
        status === 'idle' && 'text-muted-foreground',
      )}
      data-web-shell-session-status={statusKey}
      title={
        retrying && retryLabel
          ? retryLabel
          : t(`sessionsOverview.status.${status}`)
      }
    >
      {retrying ? (
        <span
          className={styles.retryingDot}
          data-web-shell-session-retrying
          aria-hidden="true"
        />
      ) : status === 'running' ? (
        <span
          className="inline-flex shrink-0"
          data-web-shell-session-loading
          aria-hidden="true"
        >
          <RunningRingIcon className="size-3 shrink-0 text-muted-foreground" />
        </span>
      ) : (
        <StatusIcon className="size-3.5" aria-hidden="true" />
      )}
      <span className="truncate">
        {t(`sessionsOverview.status.${statusKey}`)}
      </span>
    </span>
  );

  if (!hasSecondaryPills) {
    return primaryLine;
  }

  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      {primaryLine}
      <div
        className={cx(
          'flex flex-wrap items-center gap-1 whitespace-normal',
          styles.progressPills,
        )}
        data-web-shell-session-progress-pills
      >
        {pendingPromptCount > 0 && (
          <span
            className={cx(styles.progressPill, styles.progressPillWarning)}
            data-web-shell-session-queued={pendingPromptCount}
          >
            <Clock3Icon className="size-2.5 shrink-0" aria-hidden="true" />
            {t('sessionsOverview.progress.queued', {
              count: pendingPromptCount,
            })}
          </span>
        )}
        {hasRunningBackgroundTasks && (
          <span
            className={cx(styles.progressPill, styles.progressPillInfo)}
            data-web-shell-session-background="true"
          >
            <CpuIcon className="size-2.5 shrink-0" aria-hidden="true" />
            {t('sessionsOverview.progress.background')}
          </span>
        )}
        {prSummary && (
          <span
            className={cx(styles.progressPill, prSummaryToneClass(prSummary))}
            data-web-shell-session-pr-status={prSummary.kind}
          >
            {prSummary.kind === 'merged' ? (
              <GitMergeIcon className="size-2.5 shrink-0" aria-hidden="true" />
            ) : (
              <GitPullRequestIcon
                className="size-2.5 shrink-0"
                aria-hidden="true"
              />
            )}
            {formatPrSummaryLabel(prSummary, t)}
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * Compact inline progress strip displayed inside the sticky title cell on
 * narrow/mobile viewports (< 768px) so status, queue depth, background work,
 * PR state, and relative time are directly readable without hover or
 * horizontal scrolling. Hidden via CSS on desktop viewports.
 */
export function OverviewMobileProgressStrip({
  card,
  childAggregate,
  groupKind,
  t,
}: {
  card: SessionCard;
  childAggregate?: OverviewChildAggregate;
  groupKind?: OverviewGroupKind;
  t: Translate;
}) {
  const { status, pendingPromptCount, hasRunningBackgroundTasks, prSummary } =
    card;
  const retrying = isRetryingCard(card);
  const retryLabel =
    retrying && card.retryStatus
      ? formatRetryStatusLabel(card.retryStatus, t)
      : undefined;
  const statusKey = retrying ? 'retrying' : status;
  const relativeTime = card.updatedAt
    ? formatRelativeTime(card.updatedAt, t)
    : '';
  return (
    <div
      className={styles.mobileProgressStrip}
      data-web-shell-overview-mobile-summary
    >
      <span
        className={cx(
          styles.progressPill,
          status === 'error'
            ? styles.progressPillError
            : retrying ||
                status === 'needsApproval' ||
                status === 'askUserQuestion'
              ? styles.progressPillWarning
              : status === 'running'
                ? styles.progressPillInfo
                : styles.progressPillMuted,
        )}
        data-web-shell-overview-mobile-status={statusKey}
        title={retrying && retryLabel ? retryLabel : undefined}
      >
        {t(`sessionsOverview.status.${statusKey}`)}
      </span>
      {pendingPromptCount > 0 && (
        <span
          className={cx(styles.progressPill, styles.progressPillWarning)}
          data-web-shell-overview-mobile-queued={pendingPromptCount}
        >
          {t('sessionsOverview.progress.queued', {
            count: pendingPromptCount,
          })}
        </span>
      )}
      {hasRunningBackgroundTasks && (
        <span
          className={cx(styles.progressPill, styles.progressPillInfo)}
          data-web-shell-overview-mobile-background="true"
        >
          {t('sessionsOverview.progress.background')}
        </span>
      )}
      {prSummary && (
        <span
          className={cx(styles.progressPill, prSummaryToneClass(prSummary))}
          data-web-shell-overview-mobile-pr={prSummary.kind}
        >
          {formatPrSummaryLabel(prSummary, t)}
        </span>
      )}
      {childAggregate && (
        <OverviewGroupBadges
          aggregate={childAggregate}
          groupKind={groupKind}
          t={t}
          mobile
        />
      )}
      {relativeTime && (
        <span
          className="text-[11px] text-muted-foreground tabular-nums"
          data-web-shell-overview-mobile-time
        >
          {relativeTime}
        </span>
      )}
    </div>
  );
}

export function OverviewGroupBadges({
  aggregate,
  t,
  mobile = false,
  groupKind = 'parent',
}: {
  aggregate: OverviewChildAggregate;
  t: Translate;
  mobile?: boolean;
  groupKind?: OverviewGroupKind;
}) {
  const isStackGroup = groupKind === 'stack';
  const GroupIcon = isStackGroup ? ListTreeIcon : LayersIcon;
  const summary = [
    t(
      isStackGroup
        ? 'sessionsOverview.stackGroupCount'
        : 'sessionsOverview.childCount',
      { count: aggregate.total },
    ),
    aggregate.blocked > 0
      ? t('sessionsOverview.groupBlockedCount', { count: aggregate.blocked })
      : null,
    aggregate.downstreamAffected > 0
      ? t('sessionsOverview.downstreamImpactCount', {
          count: aggregate.downstreamAffected,
        })
      : null,
    aggregate.attention > 0
      ? t('sessionsOverview.childAttentionCount', {
          count: aggregate.attention,
        })
      : null,
    aggregate.error > 0
      ? t('sessionsOverview.childErrorCount', { count: aggregate.error })
      : null,
    aggregate.running > 0
      ? t('sessionsOverview.childRunningCount', { count: aggregate.running })
      : null,
    aggregate.queued > 0
      ? t('sessionsOverview.progress.queued', { count: aggregate.queued })
      : null,
    aggregate.background > 0
      ? t('sessionsOverview.childBackgroundCount', {
          count: aggregate.background,
        })
      : null,
    aggregate.prAttention > 0
      ? t('sessionsOverview.childPrAttentionCount', {
          count: aggregate.prAttention,
        })
      : null,
  ]
    .filter((part): part is string => Boolean(part))
    .join(' · ');
  return (
    <span
      className={cx(
        'items-center gap-1',
        mobile
          ? 'inline-flex shrink-0 flex-nowrap'
          : cx('shrink-0', styles.desktopGroupBadges),
      )}
      title={mobile ? summary : undefined}
      data-web-shell-overview-child-alerts={mobile ? undefined : ''}
      data-web-shell-overview-mobile-child-alerts={mobile ? '' : undefined}
    >
      <span
        className={cx(styles.progressPill, styles.progressPillMuted)}
        data-web-shell-overview-child-count={
          mobile || isStackGroup ? undefined : aggregate.total
        }
        data-web-shell-overview-stack-group-count={
          mobile || !isStackGroup ? undefined : aggregate.total
        }
      >
        <GroupIcon className="size-2.5 shrink-0" aria-hidden="true" />
        {t(
          isStackGroup
            ? 'sessionsOverview.stackGroupCount'
            : 'sessionsOverview.childCount',
          { count: aggregate.total },
        )}
      </span>
      {(aggregate.merged > 0 || aggregate.mergeReady > 0) && (
        <span
          className={cx(styles.progressPill, styles.progressPillSuccess)}
          data-web-shell-overview-child-progress={
            mobile ? undefined : `${aggregate.merged}/${aggregate.total}`
          }
          data-web-shell-overview-child-ready={
            mobile || aggregate.mergeReady === 0
              ? undefined
              : aggregate.mergeReady
          }
        >
          <GitMergeIcon className="size-2.5 shrink-0" aria-hidden="true" />
          {aggregate.merged > 0 &&
            t('sessionsOverview.groupMergedCount', {
              merged: aggregate.merged,
              count: aggregate.total,
            })}
          {aggregate.merged > 0 && aggregate.mergeReady > 0 ? ' · ' : ''}
          {aggregate.mergeReady > 0 &&
            t('sessionsOverview.groupMergeReadyCount', {
              count: aggregate.mergeReady,
            })}
        </span>
      )}
      {aggregate.blocked > 0 && (
        <span
          className={cx(styles.progressPill, styles.progressPillWarning)}
          data-web-shell-overview-child-blocked={
            mobile ? undefined : aggregate.blocked
          }
        >
          {t('sessionsOverview.groupBlockedCount', {
            count: aggregate.blocked,
          })}
        </span>
      )}
      {aggregate.downstreamAffected > 0 && (
        <span
          className={cx(styles.progressPill, styles.progressPillWarning)}
          data-web-shell-overview-child-downstream={
            mobile ? undefined : aggregate.downstreamAffected
          }
        >
          {t('sessionsOverview.downstreamImpactCount', {
            count: aggregate.downstreamAffected,
          })}
        </span>
      )}
      {aggregate.attention > 0 && (
        <span
          className={cx(styles.progressPill, styles.progressPillWarning)}
          data-web-shell-overview-child-attention={
            mobile ? undefined : aggregate.attention
          }
        >
          {t('sessionsOverview.childAttentionCount', {
            count: aggregate.attention,
          })}
        </span>
      )}
      {aggregate.error > 0 && (
        <span
          className={cx(styles.progressPill, styles.progressPillError)}
          data-web-shell-overview-child-errors={
            mobile ? undefined : aggregate.error
          }
        >
          {t('sessionsOverview.childErrorCount', { count: aggregate.error })}
        </span>
      )}
      {aggregate.running > 0 && (
        <span
          className={cx(styles.progressPill, styles.progressPillInfo)}
          data-web-shell-overview-child-running={
            mobile ? undefined : aggregate.running
          }
        >
          {t('sessionsOverview.childRunningCount', {
            count: aggregate.running,
          })}
        </span>
      )}
      {aggregate.queued > 0 && (
        <span
          className={cx(styles.progressPill, styles.progressPillWarning)}
          data-web-shell-overview-child-queued={
            mobile ? undefined : aggregate.queued
          }
        >
          {t('sessionsOverview.progress.queued', {
            count: aggregate.queued,
          })}
        </span>
      )}
      {aggregate.background > 0 && (
        <span
          className={cx(styles.progressPill, styles.progressPillInfo)}
          data-web-shell-overview-child-background={
            mobile ? undefined : aggregate.background
          }
        >
          {t('sessionsOverview.childBackgroundCount', {
            count: aggregate.background,
          })}
        </span>
      )}
      {aggregate.prAttention > 0 && (
        <span
          className={cx(styles.progressPill, styles.progressPillWarning)}
          data-web-shell-overview-child-pr-alerts={
            mobile ? undefined : aggregate.prAttention
          }
        >
          {t('sessionsOverview.childPrAttentionCount', {
            count: aggregate.prAttention,
          })}
        </span>
      )}
    </span>
  );
}
