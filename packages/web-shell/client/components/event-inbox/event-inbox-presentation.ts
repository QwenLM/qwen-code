/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { OverviewPrSignalKind } from '../overview/overview-model';
import type { EventInboxItem } from './event-inbox-types';

type Translate = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export function formatPrSignalLabel(
  kind: OverviewPrSignalKind,
  t: Translate,
  count?: number,
): string {
  switch (kind) {
    case 'conflict':
      return t('sessionsOverview.progress.prConflict');
    case 'failingCi':
      return t('sessionsOverview.progress.prFailingCi', { count: count ?? 1 });
    case 'failingVerification':
      return t('sessionsOverview.progress.prFailingVerification');
    case 'changesRequested':
      return t('sessionsOverview.progress.prChangesRequested');
    case 'unresolvedThreads':
      return t('sessionsOverview.progress.prUnresolvedThreads', {
        count: count ?? 1,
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

export function formatEventHeadline(
  item: EventInboxItem,
  t: Translate,
): string {
  const prNumber = item.card?.prSummary?.prNumber;
  switch (item.kind) {
    case 'pr_attention':
      return t('eventInbox.kind.pr_attention', { pr: prNumber ?? '' });
    case 'pr_merged_cleanup':
      return t('eventInbox.kind.pr_merged_cleanup', { pr: prNumber ?? '' });
    case 'pr_ready_to_merge':
      return t('eventInbox.kind.pr_ready_to_merge', { pr: prNumber ?? '' });
    case 'daemon_issue':
      return item.daemonIssue?.code
        ? `${t('eventInbox.kind.daemon_issue')} · ${item.daemonIssue.code}`
        : t('eventInbox.kind.daemon_issue');
    case 'main_ci_guard':
      return item.ciGuardAlert?.branch
        ? `${t('eventInbox.kind.main_ci_guard')} · ${item.ciGuardAlert.repoLabel}@${item.ciGuardAlert.branch}`
        : t('eventInbox.kind.main_ci_guard');
    default:
      return t(`eventInbox.kind.${item.kind}`);
  }
}

export function formatEventDuration(
  durationMs: number | undefined,
  t: Translate,
): string | undefined {
  if (
    durationMs === undefined ||
    !Number.isFinite(durationMs) ||
    durationMs < 1000
  ) {
    return undefined;
  }
  const totalSeconds = Math.round(durationMs / 1000);
  if (totalSeconds < 60) {
    return t('eventInbox.durationSec', { seconds: totalSeconds });
  }
  return t('eventInbox.durationMin', {
    minutes: Math.max(1, Math.round(totalSeconds / 60)),
  });
}

export function formatEventDetailChip(
  item: EventInboxItem,
  t: Translate,
): string | undefined {
  if (item.card?.prSummary) {
    const currentLabel = formatPrSignalLabel(
      item.card.prSummary.kind,
      t,
      item.card.prSummary.count,
    );
    if (
      item.previousPrSignal &&
      item.previousPrSignal !== item.card.prSummary.kind
    ) {
      return t('eventInbox.prTransition', {
        from: formatPrSignalLabel(item.previousPrSignal, t),
        to: currentLabel,
      });
    }
    if (
      item.kind === 'pr_attention' ||
      item.kind === 'pr_merged_cleanup' ||
      item.kind === 'pr_ready_to_merge'
    ) {
      return currentLabel;
    }
  }
  if (item.ciGuardAlert?.prNumber) {
    return t('eventInbox.side.draftPr', {
      pr: item.ciGuardAlert.prNumber,
    });
  }
  if (item.durationMs !== undefined) {
    return formatEventDuration(item.durationMs, t);
  }
  return undefined;
}
