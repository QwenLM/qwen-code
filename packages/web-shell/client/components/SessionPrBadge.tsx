/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useSyncExternalStore } from 'react';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import {
  CheckCircle2Icon,
  CircleXIcon,
  FileWarningIcon,
  GitCommitHorizontalIcon,
  GitCompareArrowsIcon,
  MessageSquareIcon,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { useExternalLinkOpener } from '../hooks/useExternalLinkOpener';
import { isExternalOpenUrl } from '../utils/externalOpen';
import { formatRelativeTime } from '../utils/formatRelativeTime';
import {
  isPrOpenForAutofix,
  summarizeSessionPrWatchStatus,
} from '../utils/autofixPrWatches';
import {
  acknowledgePrAttention,
  derivePrAttention,
  ensurePrAttentionBaseline,
  getPrAttentionAckVersion,
  subscribePrAttentionAck,
  type PrAttentionState,
} from '../utils/prAttention';
import { useAutofixPrOptional } from './autofixPr/AutofixPrContext';
import { SessionPrStateIcon, sessionPrStateLabel } from './SessionPrStateIcon';
import styles from './SessionPrBadge.module.css';

interface SessionPrBadgeProps {
  /** Bound PRs in binding order (last = latest). */
  prs: DaemonSessionPrInfo[];
  /** Session identifier scoping local attention acknowledgements. */
  sessionId?: string;
  /**
   * Override when the badge sits inside a listbox `role="option"` row that
   * owns roving-tabindex keyboard navigation (e.g. picker dialogs).
   */
  tabIndex?: number;
  /** Uses less spacing and no pill background in sidebar session rows. */
  compact?: boolean;
}

type Translate = ReturnType<typeof useI18n>['t'];

export interface DescribedPrAttention {
  ariaLabels: string[];
  detailLines: string[];
}

export function hasVisiblePrAttention(attention: PrAttentionState): boolean {
  return (
    attention.hasConflict ||
    attention.hasFailingCi ||
    attention.reviewDecision === 'changes_requested' ||
    attention.reviewDecision === 'approved' ||
    attention.hasNewComment ||
    attention.hasRemoteUpdate
  );
}

export function describePrAttention(
  attention: PrAttentionState,
  t: Translate,
): DescribedPrAttention {
  const reviewLabel =
    attention.reviewDecision === 'approved'
      ? t('sidebar.sessionPrApproved')
      : attention.reviewDecision === 'changes_requested'
        ? t('sidebar.sessionPrChangesRequested')
        : attention.reviewDecision === 'review_required'
          ? t('sidebar.sessionPrReviewRequired')
          : undefined;
  const ariaLabels: string[] = [];
  const detailLines: string[] = [];
  if (attention.hasConflict) {
    const label = t('sidebar.sessionPrConflict');
    ariaLabels.push(label);
    detailLines.push(label);
  }
  if (attention.hasFailingCi) {
    const ciTitle =
      attention.failingChecksCount > 0
        ? t('sidebar.sessionPrCiFailedCount', {
            count: attention.failingChecksCount,
          })
        : t('sidebar.sessionPrCiFailed');
    ariaLabels.push(ciTitle);
    const omittedChecks =
      attention.failingChecksCount - attention.failingChecks.length;
    const checksSummary =
      attention.failingChecks.length > 0
        ? omittedChecks > 0
          ? `${attention.failingChecks.join(', ')} (${t('sidebar.sessionPrCiFailedMore', { count: omittedChecks })})`
          : attention.failingChecks.join(', ')
        : '';
    detailLines.push(checksSummary ? `${ciTitle}: ${checksSummary}` : ciTitle);
  }
  if (
    attention.reviewDecision === 'approved' ||
    attention.reviewDecision === 'changes_requested'
  ) {
    ariaLabels.push(reviewLabel!);
  }
  if (reviewLabel) {
    detailLines.push(reviewLabel);
  }
  if (attention.hasNewComment) {
    const commentTime = attention.latestComment?.createdAt
      ? formatRelativeTime(attention.latestComment.createdAt, t)
      : '';
    const commentLine = attention.latestComment?.author
      ? commentTime
        ? t('sidebar.sessionPrNewCommentByAt', {
            author: attention.latestComment.author,
            time: commentTime,
          })
        : t('sidebar.sessionPrNewCommentBy', {
            author: attention.latestComment.author,
          })
      : commentTime
        ? t('sidebar.sessionPrNewCommentAt', { time: commentTime })
        : t('sidebar.sessionPrNewComment');
    ariaLabels.push(commentLine);
    detailLines.push(commentLine);
  }
  if (attention.hasRemoteUpdate) {
    const remoteLine = attention.headSha
      ? t('sidebar.sessionPrRemoteUpdateSha', {
          sha: attention.headSha.slice(0, 7),
        })
      : t('sidebar.sessionPrRemoteUpdate');
    ariaLabels.push(remoteLine);
    detailLines.push(remoteLine);
  }
  if (attention.observedAt) {
    const syncedTime =
      formatRelativeTime(attention.observedAt, t) || attention.observedAt;
    detailLines.push(t('sidebar.sessionPrUpdatedAt', { time: syncedTime }));
    if (attention.commentsStale) {
      if (attention.commentsObservedAt) {
        const commentsTime =
          formatRelativeTime(attention.commentsObservedAt, t) ||
          attention.commentsObservedAt;
        detailLines.push(
          t('sidebar.sessionPrCommentsSyncedAt', { time: commentsTime }),
        );
      } else {
        detailLines.push(t('sidebar.sessionPrCommentsUnavailable'));
      }
    }
  }
  return {
    ariaLabels,
    detailLines,
  };
}

export function PrAttentionSignals({
  attention,
}: {
  attention: PrAttentionState;
}) {
  if (!hasVisiblePrAttention(attention)) return null;
  return (
    <span
      className={styles.attentionGroup}
      data-web-shell-pr-attention=""
      aria-hidden="true"
    >
      {attention.hasConflict ? (
        <span
          className={`${styles.attentionItem} ${styles.attentionDanger}`}
          data-pr-signal="conflict"
        >
          <GitCompareArrowsIcon />
        </span>
      ) : null}
      {attention.hasFailingCi ? (
        <span
          className={`${styles.attentionItem} ${styles.attentionDanger}`}
          data-pr-signal="ci"
        >
          <CircleXIcon />
          {attention.failingChecksCount > 0
            ? attention.failingChecksCount
            : null}
        </span>
      ) : null}
      {attention.reviewDecision === 'changes_requested' ? (
        <span
          className={`${styles.attentionItem} ${styles.attentionWarning}`}
          data-pr-signal="changes_requested"
        >
          <FileWarningIcon />
        </span>
      ) : null}
      {attention.reviewDecision === 'approved' ? (
        <span
          className={`${styles.attentionItem} ${styles.attentionSuccess}`}
          data-pr-signal="approved"
        >
          <CheckCircle2Icon />
        </span>
      ) : null}
      {attention.hasNewComment ? (
        <span
          className={`${styles.attentionItem} ${styles.attentionInfo}`}
          data-pr-signal="comment"
        >
          <MessageSquareIcon />
        </span>
      ) : null}
      {attention.hasRemoteUpdate ? (
        <span
          className={`${styles.attentionItem} ${styles.attentionInfo}`}
          data-pr-signal="remote"
        >
          <GitCommitHorizontalIcon />
        </span>
      ) : null}
    </span>
  );
}

/**
 * The bound PRs the badge can open, in the order given. Bindings whose URL
 * the external opener refuses are filtered out as a defense-in-depth measure
 * on top of the daemon-side validators. Callers that lay out around the badge
 * use this to know whether it renders, and the session details tooltip lists
 * the same set.
 */
export function openableSessionPrs(
  prs: DaemonSessionPrInfo[],
): DaemonSessionPrInfo[] {
  return prs.filter((pr) => isExternalOpenUrl(pr.url));
}

/**
 * The `#N (+M)` pull-request badge shared by the sidebar session row, the
 * session overview card, and the picker dialogs. Renders the latest bound
 * PR with an overflow count and opens it through the desktop-aware
 * external-link opener.
 */
export function SessionPrBadge({
  prs,
  sessionId,
  tabIndex,
  compact = false,
}: SessionPrBadgeProps) {
  const { t } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const autofixPr = useAutofixPrOptional();
  useSyncExternalStore(
    subscribePrAttentionAck,
    getPrAttentionAckVersion,
    getPrAttentionAckVersion,
  );
  const openable = openableSessionPrs(prs);
  const latest =
    openable.length > 0 ? openable[openable.length - 1] : undefined;
  useEffect(() => {
    // Baseline every bound openable PR at list render time so non-latest PRs
    // also detect later comments before the details popover is first opened.
    for (const entry of openableSessionPrs(prs)) {
      ensurePrAttentionBaseline(sessionId, entry);
    }
  }, [sessionId, prs]);
  if (!latest) return null;
  const multiple = openable.length > 1;
  const label = multiple
    ? t('sidebar.sessionPrMultiple', {
        number: latest.number,
        count: openable.length,
      })
    : t('sidebar.sessionPr', { number: latest.number });
  const stateSuffix = sessionPrStateLabel(t, latest.state);
  const watchStatus =
    autofixPr && isPrOpenForAutofix(latest.state)
      ? summarizeSessionPrWatchStatus(autofixPr.watchIndex, openable)
      : null;
  const watchLabel = watchStatus
    ? watchStatus.status === 'needsHuman'
      ? t('autofixPr.action.needsHuman', {
          count: watchStatus.needsHumanCount,
        })
      : watchStatus.status === 'fixing'
        ? t('autofixPr.action.fixing')
        : watchStatus.status === 'retrying'
          ? t('autofixPr.action.retrying')
          : t('autofixPr.action.watching')
    : null;
  const dotClass = watchStatus
    ? watchStatus.status === 'watching'
      ? styles.watchDotWatching
      : watchStatus.status === 'fixing'
        ? styles.watchDotFixing
        : styles.watchDotAttention
    : undefined;
  const attention = derivePrAttention(sessionId, latest);
  const described = describePrAttention(attention, t);
  const ariaParts = [
    label,
    stateSuffix,
    watchLabel,
    ...described.ariaLabels,
  ].filter(Boolean);
  const baseTitle = multiple ? label : latest.url;
  const titleLines = [
    watchLabel ? `${baseTitle} · ${watchLabel}` : baseTitle,
    ...described.detailLines,
  ];
  return (
    <a
      className={
        compact
          ? `${styles.sessionPrBadge} ${styles.sessionPrBadgeCompact}`
          : styles.sessionPrBadge
      }
      href={latest.url}
      target="_blank"
      rel="noreferrer"
      aria-label={ariaParts.join(' · ')}
      title={titleLines.join('\n')}
      {...(tabIndex !== undefined ? { tabIndex } : {})}
      onClick={(event) => {
        event.stopPropagation();
        // Acknowledge only once the PR is actually opened: the desktop opener
        // is async and can fail (it toasts), and clearing the badge on a
        // failed open would lose the signal with no way to get it back.
        const openedByShell = openExternalLink(event, latest.url, {
          onOpened: () => acknowledgePrAttention(sessionId, latest),
        });
        if (!openedByShell) acknowledgePrAttention(sessionId, latest);
      }}
      onAuxClick={(event) => {
        // Middle-click / "open link in new tab" opens the PR without a click
        // event, so it acknowledges too.
        if (event.button !== 1) return;
        event.stopPropagation();
        acknowledgePrAttention(sessionId, latest);
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        // Only swallow Enter — the badge must not block roving-listbox
        // navigation keys (ArrowUp/Down/Home/End/Space) in picker dialogs.
        // Enter would otherwise activate the native anchor on top of the
        // dialog's confirm handling.
        if (event.key === 'Enter') event.stopPropagation();
      }}
    >
      <SessionPrStateIcon state={latest.state} />#{latest.number}
      {multiple ? ` +${openable.length - 1}` : ''}
      {watchStatus && (
        <span
          className={`${styles.watchDot} ${dotClass}`}
          data-autofix-pr-badge-state={watchStatus.status}
          aria-hidden="true"
        />
      )}
      <PrAttentionSignals attention={attention} />
    </a>
  );
}
