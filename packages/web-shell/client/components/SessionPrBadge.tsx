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
    if (latest) ensurePrAttentionBaseline(sessionId, latest);
  }, [sessionId, latest]);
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
  const reviewLabel =
    attention.reviewDecision === 'approved'
      ? t('sidebar.sessionPrApproved')
      : attention.reviewDecision === 'changes_requested'
        ? t('sidebar.sessionPrChangesRequested')
        : attention.reviewDecision === 'review_required'
          ? t('sidebar.sessionPrReviewRequired')
          : undefined;
  const attentionLabels: string[] = [];
  if (attention.hasConflict) {
    attentionLabels.push(t('sidebar.sessionPrConflict'));
  }
  if (attention.hasFailingCi) {
    attentionLabels.push(
      attention.failingChecksCount > 0
        ? t('sidebar.sessionPrCiFailedCount', {
            count: attention.failingChecksCount,
          })
        : t('sidebar.sessionPrCiFailed'),
    );
  }
  if (
    attention.reviewDecision === 'approved' ||
    attention.reviewDecision === 'changes_requested'
  ) {
    attentionLabels.push(reviewLabel!);
  }
  if (attention.hasNewComment) {
    attentionLabels.push(
      attention.latestComment?.author
        ? t('sidebar.sessionPrNewCommentBy', {
            author: attention.latestComment.author,
          })
        : t('sidebar.sessionPrNewComment'),
    );
  }
  if (attention.hasRemoteUpdate) {
    attentionLabels.push(
      attention.headSha
        ? t('sidebar.sessionPrRemoteUpdateSha', {
            sha: attention.headSha.slice(0, 7),
          })
        : t('sidebar.sessionPrRemoteUpdate'),
    );
  }
  const hasAttention = attentionLabels.length > 0;
  const ariaParts = [label, stateSuffix, watchLabel, ...attentionLabels].filter(
    Boolean,
  );
  const baseTitle = multiple ? label : latest.url;
  const titleLines = [watchLabel ? `${baseTitle} · ${watchLabel}` : baseTitle];
  if (attention.hasConflict) {
    titleLines.push(t('sidebar.sessionPrConflict'));
  }
  if (attention.hasFailingCi) {
    const ciTitle =
      attention.failingChecksCount > 0
        ? t('sidebar.sessionPrCiFailedCount', {
            count: attention.failingChecksCount,
          })
        : t('sidebar.sessionPrCiFailed');
    const omittedChecks =
      attention.failingChecksCount - attention.failingChecks.length;
    const checksSummary =
      attention.failingChecks.length > 0
        ? omittedChecks > 0
          ? `${attention.failingChecks.join(', ')} (${t('sidebar.sessionPrCiFailedMore', { count: omittedChecks })})`
          : attention.failingChecks.join(', ')
        : '';
    titleLines.push(checksSummary ? `${ciTitle}: ${checksSummary}` : ciTitle);
  }
  if (reviewLabel) {
    titleLines.push(reviewLabel);
  }
  if (attention.hasNewComment) {
    titleLines.push(
      attention.latestComment?.author
        ? t('sidebar.sessionPrNewCommentBy', {
            author: attention.latestComment.author,
          })
        : t('sidebar.sessionPrNewComment'),
    );
  }
  if (attention.hasRemoteUpdate) {
    titleLines.push(
      attention.headSha
        ? t('sidebar.sessionPrRemoteUpdateSha', {
            sha: attention.headSha.slice(0, 7),
          })
        : t('sidebar.sessionPrRemoteUpdate'),
    );
  }
  if (attention.observedAt) {
    titleLines.push(
      t('sidebar.sessionPrUpdatedAt', { time: attention.observedAt }),
    );
  }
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
        acknowledgePrAttention(sessionId, latest);
        openExternalLink(event, latest.url);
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
      {hasAttention ? (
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
      ) : null}
    </a>
  );
}
