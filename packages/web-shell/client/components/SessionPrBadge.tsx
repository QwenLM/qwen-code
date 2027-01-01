/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import type {
  DaemonSessionPrInfo,
  DaemonSessionPrVerificationReason,
  DaemonSessionPrVerificationStatus,
} from '@qwen-code/sdk/daemon';
import {
  EyeIcon,
  WrenchIcon,
  RotateCwIcon,
  UserRoundIcon,
  AlarmClockIcon,
  CloudOffIcon,
  CircleCheckIcon,
  CircleDotDashedIcon,
  CircleXIcon,
  Clock3Icon,
  FileDiffIcon,
  FlaskConicalIcon,
  FlaskConicalOffIcon,
  GitCommitHorizontalIcon,
  GitCompareArrowsIcon,
  MessageSquareDotIcon,
  MessageSquareTextIcon,
  MessageSquareWarningIcon,
  ShieldAlertIcon,
  TriangleAlertIcon,
  UserCheckIcon,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { useExternalLinkOpener } from '../hooks/useExternalLinkOpener';
import { isExternalOpenUrl } from '../utils/externalOpen';
import { formatRelativeTime } from '../utils/formatRelativeTime';
import { canonicalSessionPrUrl } from '../utils/pr-command';
import {
  isPrOpenForAutofix,
  normalizePrUrlKey,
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
import {
  SidebarHoverSuppressionContext,
  dismissPrBadgeTooltips,
  dismissSessionDetailsHover,
  subscribePrBadgeTooltipDismiss,
} from './sidebar/sidebar-hover-suppression';
import { SessionPrStateIcon, sessionPrStateLabel } from './SessionPrStateIcon';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';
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
  /** Hides the watch state text beside its icon; tooltip, action sheet, and
   * accessible name still describe the status. */
  watchIconOnly?: boolean;
  /**
   * Optional in-app activation handler (e.g. opening the mobile Action Sheet
   * instead of navigating directly to external GitHub). When set, renders a
   * button trigger rather than an external anchor.
   */
  onActivate?: (triggerEl: HTMLElement) => void;
  /**
   * Optional in-app PR decision console opener. Renders a button trigger when
   * no {@link onActivate} sheet handler is present; returning `false` falls
   * back to opening the PR on GitHub.
   */
  onOpenPrConsole?: (pr: DaemonSessionPrInfo) => boolean | void;
  /**
   * Workspace owning the session. When supplied inside a
   * {@link PrConsoleOpenerContext}, plain clicks open the in-app decision
   * console for that workspace without threading an explicit callback.
   */
  workspaceCwd?: string;
}

export interface PrConsoleOpenRequest {
  number: number;
  url: string;
  workspaceCwd?: string;
}

export type OpenPrConsoleHandler = (
  request: PrConsoleOpenRequest,
) => boolean | void;

export const PrBadgeInDetailsAnchor = createContext(false);

export const PrConsoleOpenerContext = createContext<
  OpenPrConsoleHandler | undefined
>(undefined);

export function usePrConsoleOpener(): OpenPrConsoleHandler | undefined {
  return useContext(PrConsoleOpenerContext);
}

type Translate = ReturnType<typeof useI18n>['t'];

const watchIcons = {
  watching: EyeIcon,
  fixing: WrenchIcon,
  retrying: RotateCwIcon,
  needsHuman: UserRoundIcon,
  overdue: AlarmClockIcon,
  pending: Clock3Icon,
  unknown: CloudOffIcon,
};

export function sessionWatchStatus(
  ctx: ReturnType<typeof useAutofixPrOptional>,
  prs: readonly DaemonSessionPrInfo[],
) {
  if (!ctx?.loaded) return null;
  if (ctx.error !== null) {
    return prs.some(
      (pr) =>
        isPrOpenForAutofix(pr.state) && normalizePrUrlKey(pr.url) !== null,
    )
      ? { status: 'unknown' as const, needsHumanCount: 0 }
      : null;
  }
  return summarizeSessionPrWatchStatus(ctx.watchIndex, prs);
}

export function describeSessionWatch(
  ctx: ReturnType<typeof useAutofixPrOptional>,
  prs: readonly DaemonSessionPrInfo[],
  t: Translate,
  compact = false,
) {
  const info = sessionWatchStatus(ctx, prs);
  if (!info) return null;
  const { status, needsHumanCount: count } = info;
  const Icon = watchIcons[status];
  const text = t(`sessionWatch.${status}`, { count });
  const visible = compact
    ? status === 'needsHuman'
      ? String(count)
      : t(`sessionWatch.short.${status}`)
    : text;
  const detail = status === 'unknown' ? t('sessionWatch.unavailable') : text;
  const label = detail.toLowerCase().includes(visible.toLowerCase())
    ? detail
    : `${visible} (${detail})`;
  return {
    label,
    detail,
    signal: (
      <span
        className={styles.watchSignal}
        data-autofix-pr-badge-state={status}
        aria-hidden="true"
      >
        <Icon />
        <span>{visible}</span>
      </span>
    ),
  };
}

export type PrAttentionSignalKind =
  | 'conflict'
  | 'ci'
  | 'ci_pending'
  | 'unresolved_threads'
  | 'changes_requested'
  | 'verification_failed'
  | 'verification'
  | 'ready_to_merge'
  | 'approved'
  | 'review_required'
  | 'behind'
  | 'merge_blocked'
  | 'comment'
  | 'latest_comment'
  | 'remote';

export type PrAttentionTone =
  | 'danger'
  | 'warning'
  | 'success'
  | 'info'
  | 'muted';

export interface PrAttentionDetailItem {
  kind: PrAttentionSignalKind;
  tone: PrAttentionTone;
  label: string;
  detail?: string;
}

export interface DescribedPrAttention {
  ariaLabels: string[];
  detailLines: string[];
  items: PrAttentionDetailItem[];
  metaLines: string[];
}

const PRIMARY_ATTENTION_PRIORITY: PrAttentionSignalKind[] = [
  'conflict',
  'ci',
  'changes_requested',
  'verification_failed',
  'unresolved_threads',
  'behind',
  'merge_blocked',
  'ci_pending',
  'review_required',
  'ready_to_merge',
  'approved',
  // Weakest signals: a new comment or a remote update is worth surfacing only
  // when no review/CI conclusion competes for the one primary slot.
  'comment',
  'remote',
];

const STACK_BLOCKING_SIGNAL_KINDS: ReadonlySet<PrAttentionSignalKind> = new Set(
  ['conflict', 'ci', 'changes_requested', 'verification_failed'],
);

export interface CompactPrStatus {
  isDraft: boolean;
  statusLabel?: string;
  statusTone?: PrAttentionTone;
  statusToneClass?: string;
  blockingSignal?: {
    kind: PrAttentionSignalKind;
    tone: 'danger' | 'warning';
  };
  summary?: string;
}

export function describeCompactPrStatus(
  sessionId: string | undefined,
  pr: DaemonSessionPrInfo,
  t: Translate,
): CompactPrStatus {
  const attention = derivePrAttention(sessionId, pr);
  const described = describePrAttention(attention, t);
  const signal = selectPrimaryPrAttentionItem(described);
  const stateLabel = sessionPrStateLabel(t, pr.state, attention.isDraft);
  const statusLabel = signal?.label ?? stateLabel;
  const statusTone: PrAttentionTone | undefined = signal
    ? signal.tone
    : stateLabel
      ? 'muted'
      : undefined;
  const blockingSignal =
    signal && STACK_BLOCKING_SIGNAL_KINDS.has(signal.kind)
      ? {
          kind: signal.kind,
          tone: (signal.tone === 'danger' ? 'danger' : 'warning') as
            | 'danger'
            | 'warning',
        }
      : undefined;
  const summaryParts: string[] = [];
  if (stateLabel) summaryParts.push(stateLabel);
  if (signal?.label && signal.label !== stateLabel) {
    summaryParts.push(signal.label);
  }
  return {
    isDraft: attention.isDraft,
    ...(statusLabel ? { statusLabel } : {}),
    ...(statusTone
      ? { statusTone, statusToneClass: TONE_CLASS[statusTone] }
      : {}),
    ...(blockingSignal ? { blockingSignal } : {}),
    ...(summaryParts.length > 0 ? { summary: summaryParts.join(' · ') } : {}),
  };
}

export function selectPrimaryPrAttentionItem(
  described: DescribedPrAttention,
): PrAttentionDetailItem | undefined {
  for (const kind of PRIMARY_ATTENTION_PRIORITY) {
    const item = described.items.find((candidate) => candidate.kind === kind);
    if (item) return item;
  }
  return undefined;
}

const SIGNAL_ICONS: Record<PrAttentionSignalKind, typeof CircleXIcon> = {
  conflict: TriangleAlertIcon,
  ci: CircleXIcon,
  ci_pending: CircleDotDashedIcon,
  unresolved_threads: MessageSquareWarningIcon,
  changes_requested: FileDiffIcon,
  verification_failed: FlaskConicalOffIcon,
  verification: FlaskConicalIcon,
  ready_to_merge: CircleCheckIcon,
  approved: UserCheckIcon,
  review_required: Clock3Icon,
  behind: GitCompareArrowsIcon,
  merge_blocked: ShieldAlertIcon,
  comment: MessageSquareDotIcon,
  latest_comment: MessageSquareTextIcon,
  remote: GitCommitHorizontalIcon,
};

const VERIFICATION_STATUS_KEYS: Record<
  DaemonSessionPrVerificationStatus,
  string
> = {
  running: 'sidebar.sessionPrVerificationRunning',
  passed: 'sidebar.sessionPrVerificationPassed',
  passed_with_findings: 'sidebar.sessionPrVerificationPassedWithFindings',
  failed: 'sidebar.sessionPrVerificationFailed',
  inconclusive: 'sidebar.sessionPrVerificationInconclusive',
  incomplete: 'sidebar.sessionPrVerificationIncomplete',
};

const VERIFICATION_STATUS_TONES: Record<
  DaemonSessionPrVerificationStatus,
  PrAttentionTone
> = {
  running: 'info',
  passed: 'success',
  passed_with_findings: 'warning',
  failed: 'danger',
  inconclusive: 'muted',
  incomplete: 'muted',
};

const VERIFICATION_REASON_KEYS: Record<
  DaemonSessionPrVerificationReason,
  string
> = {
  merge_ready: 'sidebar.sessionPrVerificationReasonMergeReady',
  findings: 'sidebar.sessionPrVerificationReasonFindings',
  blocked: 'sidebar.sessionPrVerificationReasonBlocked',
  flaky: 'sidebar.sessionPrVerificationReasonFlaky',
  build_failed: 'sidebar.sessionPrVerificationReasonBuildFailed',
  cancelled: 'sidebar.sessionPrVerificationReasonCancelled',
  timeout: 'sidebar.sessionPrVerificationReasonTimeout',
  infra_error: 'sidebar.sessionPrVerificationReasonInfraError',
  skipped: 'sidebar.sessionPrVerificationReasonSkipped',
  unavailable: 'sidebar.sessionPrVerificationReasonUnavailable',
  inconclusive: 'sidebar.sessionPrVerificationReasonInconclusive',
};

const TONE_CLASS: Record<PrAttentionTone, string> = {
  danger: styles.attentionDanger,
  warning: styles.attentionWarning,
  success: styles.attentionSuccess,
  info: styles.attentionInfo,
  muted: styles.attentionMuted,
};

export function hasVisiblePrAttention(attention: PrAttentionState): boolean {
  return (
    attention.hasConflict ||
    attention.hasFailingCi ||
    attention.hasPendingCi ||
    attention.unresolvedReviewThreadsCount > 0 ||
    attention.reviewDecision === 'changes_requested' ||
    attention.hasFailingVerification ||
    attention.isMergeReady ||
    attention.reviewDecision === 'approved' ||
    attention.hasNewComment ||
    attention.hasRemoteUpdate
  );
}

function buildVerificationDetailItem(
  attention: PrAttentionState,
  t: Translate,
): PrAttentionDetailItem | undefined {
  const verification = attention.verification;
  if (!verification) return undefined;
  const statusLabel = t(VERIFICATION_STATUS_KEYS[verification.status]);
  const isStaleHead = Boolean(
    attention.headSha &&
      verification.headSha &&
      !attention.verificationMatchesHead,
  );
  const isUnattributedHead = Boolean(
    !attention.headSha && verification.headSha,
  );
  const isUnattributedRunning =
    !attention.verificationMatchesHead &&
    !verification.headSha &&
    verification.status === 'running';
  const label = isStaleHead
    ? `${statusLabel} · ${t('sidebar.sessionPrVerificationStaleHead', {
        sha: verification.headSha!.slice(0, 7),
      })}`
    : isUnattributedHead
      ? `${statusLabel} · ${verification.headSha!.slice(0, 7)}`
      : statusLabel;
  const detailParts: string[] = [];
  if (verification.reason) {
    detailParts.push(t(VERIFICATION_REASON_KEYS[verification.reason]));
  }
  if (
    verification.assertionsPassed !== undefined &&
    verification.assertionsFailed !== undefined &&
    verification.assertionsTotal !== undefined
  ) {
    detailParts.push(
      t('sidebar.sessionPrVerificationAssertions', {
        passed: verification.assertionsPassed,
        failed: verification.assertionsFailed,
        total: verification.assertionsTotal,
      }),
    );
  }
  const detail = detailParts.join(' · ');
  const kind: PrAttentionSignalKind = attention.hasFailingVerification
    ? 'verification_failed'
    : 'verification';
  const tone: PrAttentionTone = attention.hasFailingVerification
    ? 'danger'
    : isUnattributedRunning
      ? 'info'
      : attention.verificationMatchesHead
        ? VERIFICATION_STATUS_TONES[verification.status]
        : 'muted';
  return {
    kind,
    tone,
    label,
    ...(detail ? { detail } : {}),
  };
}

export function describePrAttention(
  attention: PrAttentionState,
  t: Translate,
): DescribedPrAttention {
  const reviewLabel =
    attention.reviewDecision === 'changes_requested'
      ? t('sidebar.sessionPrChangesRequested')
      : attention.reviewDecision === 'review_required'
        ? t('sidebar.sessionPrReviewRequired')
        : undefined;
  const ariaLabels: string[] = [];
  const detailLines: string[] = [];
  const items: PrAttentionDetailItem[] = [];
  const metaLines: string[] = [];
  if (attention.hasConflict) {
    const label = t('sidebar.sessionPrConflict');
    ariaLabels.push(label);
    detailLines.push(label);
    items.push({ kind: 'conflict', tone: 'danger', label });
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
    items.push({
      kind: 'ci',
      tone: 'danger',
      label: ciTitle,
      ...(checksSummary ? { detail: checksSummary } : {}),
    });
  }
  if (attention.hasPendingCi || attention.pendingChecksCount > 0) {
    const ciTitle =
      attention.pendingChecksCount > 0
        ? t('sidebar.sessionPrCiPendingCount', {
            count: attention.pendingChecksCount,
          })
        : t('sidebar.sessionPrCiPending');
    ariaLabels.push(ciTitle);
    const omittedChecks =
      attention.pendingChecksCount - attention.pendingChecks.length;
    const checksSummary =
      attention.pendingChecks.length > 0
        ? omittedChecks > 0
          ? `${attention.pendingChecks.join(', ')} (${t('sidebar.sessionPrCiFailedMore', { count: omittedChecks })})`
          : attention.pendingChecks.join(', ')
        : '';
    detailLines.push(checksSummary ? `${ciTitle}: ${checksSummary}` : ciTitle);
    items.push({
      kind: 'ci_pending',
      tone: 'muted',
      label: ciTitle,
      ...(checksSummary ? { detail: checksSummary } : {}),
    });
  }
  if (attention.unresolvedReviewThreadsCount > 0) {
    const threadsLabel = attention.unresolvedReviewThreadsTruncated
      ? t('sidebar.sessionPrUnresolvedThreadsOverflow', {
          count: attention.unresolvedReviewThreadsCount,
        })
      : t('sidebar.sessionPrUnresolvedThreads', {
          count: attention.unresolvedReviewThreadsCount,
        });
    const omittedThreadAuthors =
      attention.unresolvedReviewThreadAuthorsCount -
      attention.unresolvedReviewThreadAuthors.length;
    const showPerAuthorThreadCounts =
      attention.unresolvedReviewThreadAuthors.length > 1 ||
      omittedThreadAuthors > 0 ||
      attention.unresolvedReviewThreadsTruncated ||
      (attention.unresolvedReviewThreadAuthors.length === 1 &&
        attention.unresolvedReviewThreadAuthors[0]!.count !==
          attention.unresolvedReviewThreadsCount);
    const formattedThreadAuthors = attention.unresolvedReviewThreadAuthors
      .map((entry) =>
        showPerAuthorThreadCounts
          ? `@${entry.author} (${entry.count})`
          : `@${entry.author}`,
      )
      .join(', ');
    const threadAuthorsSummary =
      formattedThreadAuthors.length > 0
        ? omittedThreadAuthors > 0
          ? `${formattedThreadAuthors} (${t('sidebar.sessionPrMore', { count: omittedThreadAuthors })})`
          : formattedThreadAuthors
        : '';
    const threadsLine = threadAuthorsSummary
      ? `${threadsLabel}: ${threadAuthorsSummary}`
      : threadsLabel;
    ariaLabels.push(threadsLine);
    detailLines.push(threadsLine);
    items.push({
      kind: 'unresolved_threads',
      tone: 'warning',
      label: threadsLabel,
      ...(threadAuthorsSummary ? { detail: threadAuthorsSummary } : {}),
    });
  }
  if (attention.reviewDecision === 'changes_requested' && reviewLabel) {
    const changesRequestedTitle =
      attention.changesRequestedByCount > 1
        ? t('sidebar.sessionPrChangesRequestedCount', {
            count: attention.changesRequestedByCount,
          })
        : reviewLabel;
    const omittedRequesters =
      attention.changesRequestedByCount - attention.changesRequestedBy.length;
    const formattedRequesters = attention.changesRequestedBy
      .map((login) => `@${login}`)
      .join(', ');
    const requestersSummary =
      formattedRequesters.length > 0
        ? omittedRequesters > 0
          ? `${formattedRequesters} (${t('sidebar.sessionPrMore', { count: omittedRequesters })})`
          : formattedRequesters
        : '';
    const changesRequestedLine = requestersSummary
      ? `${changesRequestedTitle}: ${requestersSummary}`
      : changesRequestedTitle;
    ariaLabels.push(changesRequestedLine);
    detailLines.push(changesRequestedLine);
    items.push({
      kind: 'changes_requested',
      tone: 'warning',
      label: changesRequestedTitle,
      ...(requestersSummary ? { detail: requestersSummary } : {}),
    });
  }
  const verificationItem = buildVerificationDetailItem(attention, t);
  if (verificationItem && verificationItem.kind === 'verification_failed') {
    ariaLabels.push(verificationItem.label);
    detailLines.push(
      verificationItem.detail
        ? `${verificationItem.label}: ${verificationItem.detail}`
        : verificationItem.label,
    );
    items.push(verificationItem);
  }
  if (attention.isMergeReady) {
    const readyLabel = t('sidebar.sessionPrReadyToMerge');
    ariaLabels.push(readyLabel);
    detailLines.push(readyLabel);
    items.push({ kind: 'ready_to_merge', tone: 'success', label: readyLabel });
  }
  // `approvedBy` is already gated on the decision by `derivePrAttention`:
  // names alone open this row for a partial approval (`review_required`),
  // never next to `changes_requested`.
  if (
    attention.reviewDecision === 'approved' ||
    attention.approvedBy.length > 0
  ) {
    const approvedTitle =
      attention.approvedByCount > 1
        ? t('sidebar.sessionPrApprovedCount', {
            count: attention.approvedByCount,
          })
        : t('sidebar.sessionPrApproved');
    const omittedApprovers =
      attention.approvedByCount - attention.approvedBy.length;
    const formattedApprovers = attention.approvedBy
      .map((login) => `@${login}`)
      .join(', ');
    const approversSummary =
      formattedApprovers.length > 0
        ? omittedApprovers > 0
          ? `${formattedApprovers} (${t('sidebar.sessionPrMore', { count: omittedApprovers })})`
          : formattedApprovers
        : '';
    const approvedLine = approversSummary
      ? `${approvedTitle}: ${approversSummary}`
      : approvedTitle;
    if (attention.reviewDecision === 'approved' && !attention.isMergeReady) {
      ariaLabels.push(approvedLine);
    }
    detailLines.push(approvedLine);
    items.push({
      kind: 'approved',
      tone: 'success',
      label: approvedTitle,
      ...(approversSummary ? { detail: approversSummary } : {}),
    });
  }
  if (attention.reviewDecision === 'review_required' && reviewLabel) {
    detailLines.push(reviewLabel);
    items.push({
      kind: 'review_required',
      tone: 'muted',
      label: reviewLabel,
    });
  }
  if (attention.isBehind) {
    const behindLabel = t('sidebar.sessionPrBehindBase');
    detailLines.push(behindLabel);
    items.push({ kind: 'behind', tone: 'muted', label: behindLabel });
  }
  if (attention.isMergeBlocked) {
    const blockedLabel = t('sidebar.sessionPrMergeBlocked');
    detailLines.push(blockedLabel);
    items.push({ kind: 'merge_blocked', tone: 'muted', label: blockedLabel });
  }
  if (verificationItem && verificationItem.kind !== 'verification_failed') {
    detailLines.push(
      verificationItem.detail
        ? `${verificationItem.label}: ${verificationItem.detail}`
        : verificationItem.label,
    );
    items.push(verificationItem);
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
    const excerpt = attention.latestComment?.excerpt;
    ariaLabels.push(commentLine);
    detailLines.push(excerpt ? `${commentLine}: ${excerpt}` : commentLine);
    items.push({
      kind: 'comment',
      tone: 'info',
      label: commentLine,
      ...(excerpt ? { detail: excerpt } : {}),
    });
  } else if (attention.latestComment) {
    const commentTime = attention.latestComment.createdAt
      ? formatRelativeTime(attention.latestComment.createdAt, t)
      : '';
    const commentLine = attention.latestComment.author
      ? commentTime
        ? t('sidebar.sessionPrLatestCommentByAt', {
            author: attention.latestComment.author,
            time: commentTime,
          })
        : t('sidebar.sessionPrLatestCommentBy', {
            author: attention.latestComment.author,
          })
      : commentTime
        ? t('sidebar.sessionPrLatestCommentAt', { time: commentTime })
        : t('sidebar.sessionPrLatestComment');
    const excerpt = attention.latestComment.excerpt;
    detailLines.push(excerpt ? `${commentLine}: ${excerpt}` : commentLine);
    items.push({
      kind: 'latest_comment',
      tone: 'muted',
      label: commentLine,
      ...(excerpt ? { detail: excerpt } : {}),
    });
  }
  if (attention.hasRemoteUpdate) {
    const remoteLine = attention.headSha
      ? t('sidebar.sessionPrRemoteUpdateSha', {
          sha: attention.headSha.slice(0, 7),
        })
      : t('sidebar.sessionPrRemoteUpdate');
    ariaLabels.push(remoteLine);
    detailLines.push(remoteLine);
    items.push({ kind: 'remote', tone: 'info', label: remoteLine });
  }
  if (attention.headSha && !attention.hasRemoteUpdate) {
    const headLine = t('sidebar.sessionPrRemoteUpdateSha', {
      sha: attention.headSha.slice(0, 7),
    });
    detailLines.push(headLine);
    metaLines.push(headLine);
  }
  if (attention.observedAt) {
    const syncedTime =
      formatRelativeTime(attention.observedAt, t) || attention.observedAt;
    const syncedLine = t('sidebar.sessionPrUpdatedAt', { time: syncedTime });
    detailLines.push(syncedLine);
    metaLines.push(syncedLine);
    if (attention.commentsStale) {
      if (attention.commentsObservedAt) {
        const commentsTime =
          formatRelativeTime(attention.commentsObservedAt, t) ||
          attention.commentsObservedAt;
        const commentsLine = t('sidebar.sessionPrCommentsSyncedAt', {
          time: commentsTime,
        });
        detailLines.push(commentsLine);
        metaLines.push(commentsLine);
      } else {
        const unavailableLine = t('sidebar.sessionPrCommentsUnavailable');
        detailLines.push(unavailableLine);
        metaLines.push(unavailableLine);
      }
    }
  }
  return {
    ariaLabels,
    detailLines,
    items,
    metaLines,
  };
}

export function PrAttentionSignalRow({
  item,
}: {
  item: PrAttentionDetailItem;
}) {
  const Icon = SIGNAL_ICONS[item.kind];
  const isMutedContext =
    item.kind === 'latest_comment' ||
    (item.kind === 'verification' && item.tone === 'muted');
  return (
    <div
      className={
        isMutedContext
          ? `${styles.attentionDetailRow} ${styles.attentionDetailRowMuted}`
          : styles.attentionDetailRow
      }
      data-pr-signal={item.kind}
      data-pr-tone={item.tone}
    >
      <Icon
        className={`${styles.attentionDetailIcon} ${TONE_CLASS[item.tone]}`}
        aria-hidden="true"
      />
      <span className={styles.attentionDetailText}>
        <span className={styles.attentionDetailLabel}>{item.label}</span>
        {item.detail ? (
          <span className={styles.attentionDetailSub}>{item.detail}</span>
        ) : null}
      </span>
    </div>
  );
}

export function PrAttentionDetailList({
  described,
  className,
}: {
  described: DescribedPrAttention;
  className?: string;
}) {
  if (described.items.length === 0 && described.metaLines.length === 0) {
    return null;
  }
  return (
    <div
      className={
        className
          ? `${styles.attentionDetailList} ${className}`
          : styles.attentionDetailList
      }
      data-web-shell-pr-attention-details=""
    >
      {described.items.map((item) => (
        <PrAttentionSignalRow key={item.kind} item={item} />
      ))}
      {described.metaLines.length > 0 ? (
        <div className={styles.attentionMetaList} data-pr-meta="">
          {described.metaLines.map((line) => (
            <div key={line} className={styles.attentionMetaLine}>
              {line}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function PrAttentionSignals({
  attention,
}: {
  attention: PrAttentionState;
}) {
  if (!hasVisiblePrAttention(attention)) return null;
  const ConflictIcon = SIGNAL_ICONS.conflict;
  const CiIcon = SIGNAL_ICONS.ci;
  const CiPendingIcon = SIGNAL_ICONS.ci_pending;
  const UnresolvedThreadsIcon = SIGNAL_ICONS.unresolved_threads;
  const ChangesRequestedIcon = SIGNAL_ICONS.changes_requested;
  const VerificationFailedIcon = SIGNAL_ICONS.verification_failed;
  const ReadyToMergeIcon = SIGNAL_ICONS.ready_to_merge;
  const ApprovedIcon = SIGNAL_ICONS.approved;
  const CommentIcon = SIGNAL_ICONS.comment;
  const RemoteIcon = SIGNAL_ICONS.remote;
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
          <ConflictIcon />
        </span>
      ) : null}
      {attention.hasFailingCi ? (
        <span
          className={`${styles.attentionItem} ${styles.attentionDanger}`}
          data-pr-signal="ci"
        >
          <CiIcon />
          {attention.failingChecksCount > 0
            ? attention.failingChecksCount
            : null}
        </span>
      ) : null}
      {!attention.hasFailingCi && attention.hasPendingCi ? (
        <span
          className={`${styles.attentionItem} ${styles.attentionMuted}`}
          data-pr-signal="ci_pending"
        >
          <CiPendingIcon />
          {attention.pendingChecksCount > 0
            ? attention.pendingChecksCount
            : null}
        </span>
      ) : null}
      {attention.unresolvedReviewThreadsCount > 0 ? (
        <span
          className={`${styles.attentionItem} ${styles.attentionWarning}`}
          data-pr-signal="unresolved_threads"
        >
          <UnresolvedThreadsIcon />
          {attention.unresolvedReviewThreadsTruncated
            ? `${attention.unresolvedReviewThreadsCount}+`
            : attention.unresolvedReviewThreadsCount}
        </span>
      ) : null}
      {attention.reviewDecision === 'changes_requested' ? (
        <span
          className={`${styles.attentionItem} ${styles.attentionWarning}`}
          data-pr-signal="changes_requested"
        >
          <ChangesRequestedIcon />
        </span>
      ) : null}
      {attention.hasFailingVerification ? (
        <span
          className={`${styles.attentionItem} ${styles.attentionDanger}`}
          data-pr-signal="verification_failed"
        >
          <VerificationFailedIcon />
        </span>
      ) : null}
      {attention.isMergeReady ? (
        <span
          className={`${styles.attentionItem} ${styles.attentionSuccess}`}
          data-pr-signal="ready_to_merge"
        >
          <ReadyToMergeIcon />
        </span>
      ) : null}
      {!attention.isMergeReady && attention.reviewDecision === 'approved' ? (
        <span
          className={`${styles.attentionItem} ${styles.attentionSuccess}`}
          data-pr-signal="approved"
        >
          <ApprovedIcon />
        </span>
      ) : null}
      {attention.hasNewComment ? (
        <span
          className={`${styles.attentionItem} ${styles.attentionInfo}`}
          data-pr-signal="comment"
        >
          <CommentIcon />
        </span>
      ) : null}
      {attention.hasRemoteUpdate ? (
        <span
          className={`${styles.attentionItem} ${styles.attentionInfo}`}
          data-pr-signal="remote"
        >
          <RemoteIcon />
        </span>
      ) : null}
    </span>
  );
}

/**
 * The bound PRs the badge can open, deduplicated, in binding order (oldest
 * first). The input must already be in binding order: a binding that a later
 * entry repeats is one entry, and the newest occurrence is the one kept.
 * Bindings whose URL the external opener refuses are filtered out as a
 * defense-in-depth measure on top of the daemon-side validators. The session
 * details tooltip lists the same set. A caller that only needs to know whether
 * the badge renders asks whether any binding is openable instead:
 * deduplication cannot empty a non-empty set.
 */
export function openableSessionPrs(
  prs: readonly DaemonSessionPrInfo[],
): DaemonSessionPrInfo[] {
  // The reader validates shape, not uniqueness, so a hand-edited sidecar can
  // repeat a URL; deduping here keeps the badge's overflow count, the details
  // rows and the autofix menu on the same set instead of letting one surface
  // collapse a row the others still count.
  const seen = new Set<string>();
  const newestFirst: DaemonSessionPrInfo[] = [];
  for (let i = prs.length - 1; i >= 0; i -= 1) {
    const pr = prs[i]!;
    if (!isExternalOpenUrl(pr.url)) continue;
    const identity = canonicalSessionPrUrl(pr.url);
    if (seen.has(identity)) continue;
    seen.add(identity);
    newestFirst.push(pr);
  }
  return newestFirst.reverse();
}

/**
 * Keeps partitioning and the autofix launch gate on the same state set, so a
 * new state cannot be active in one place and terminal in the other.
 */
export function isTerminalSessionPr(
  pr: Pick<DaemonSessionPrInfo, 'state'>,
): boolean {
  return !isPrOpenForAutofix(pr.state);
}

export function partitionSessionPrsForDisplay(
  prs: readonly DaemonSessionPrInfo[],
): { active: DaemonSessionPrInfo[]; terminal: DaemonSessionPrInfo[] } {
  return partitionOpenableSessionPrs(openableSessionPrs(prs));
}

function partitionOpenableSessionPrs(
  openable: readonly DaemonSessionPrInfo[],
): { active: DaemonSessionPrInfo[]; terminal: DaemonSessionPrInfo[] } {
  const active: DaemonSessionPrInfo[] = [];
  const terminal: DaemonSessionPrInfo[] = [];
  for (let i = openable.length - 1; i >= 0; i -= 1) {
    const pr = openable[i]!;
    if (isTerminalSessionPr(pr)) {
      terminal.push(pr);
    } else {
      active.push(pr);
    }
  }
  return { active, terminal };
}

export function orderSessionPrsForDisplay(
  prs: readonly DaemonSessionPrInfo[],
): DaemonSessionPrInfo[] {
  const { active, terminal } = partitionSessionPrsForDisplay(prs);
  return [...active, ...terminal];
}

const TOOLTIP_MAX_INDIVIDUAL_TERMINAL_PRS = 2;

/**
 * Lives in its own component so the per-row attention derivation only runs
 * while the tooltip portal is actually mounted. Inline JSX in the badge body
 * would recompute every non-primary PR on each sidebar re-render even though
 * at most one tooltip is open at a time.
 */
function PrTooltipOtherPrs({
  sessionId,
  entries,
  collapsedTerminalCount,
}: {
  sessionId: SessionPrBadgeProps['sessionId'];
  entries: readonly DaemonSessionPrInfo[];
  collapsedTerminalCount: number;
}) {
  const { t } = useI18n();
  return (
    <div
      className={styles.prTooltipOtherSection}
      data-web-shell-pr-badge-other-prs=""
    >
      <div className={styles.prTooltipOtherHeading}>
        {t('sidebar.sessionPrOtherHeading')}
      </div>
      {entries.map((entry, index) => {
        const compactStatus = describeCompactPrStatus(sessionId, entry, t);
        return (
          <div
            key={`${index}-${entry.number}`}
            className={styles.prTooltipOtherRow}
            data-web-shell-pr-badge-other-pr={entry.number}
          >
            <SessionPrStateIcon
              state={entry.state}
              isDraft={compactStatus.isDraft}
            />
            <span className={styles.prTooltipOtherNumber}>#{entry.number}</span>
            {compactStatus.statusLabel ? (
              <span
                className={`${styles.prTooltipOtherStatus} ${
                  compactStatus.statusToneClass ?? styles.attentionMuted
                }`}
              >
                {compactStatus.statusLabel}
              </span>
            ) : null}
          </div>
        );
      })}
      {collapsedTerminalCount > 0 ? (
        <div
          className={styles.prTooltipOtherSummary}
          data-web-shell-pr-badge-other-terminal-summary=""
        >
          {t('sidebar.sessionPrCompletedCount', {
            count: collapsedTerminalCount,
          })}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The `#N (+M)` pull-request badge shared by the sidebar session row, the
 * session overview card, and the picker dialogs. Renders the latest active
 * bound PR (falling back to the latest terminal PR when all are merged or
 * closed) with an overflow count and opens it through the desktop-aware
 * external-link opener.
 */
export function SessionPrBadge({
  prs,
  sessionId,
  tabIndex,
  compact = false,
  watchIconOnly = false,
  onActivate,
  onOpenPrConsole,
  workspaceCwd,
}: SessionPrBadgeProps) {
  const { t } = useI18n();
  const contextOpenPrConsole = usePrConsoleOpener();
  const resolvedOpenPrConsole =
    onOpenPrConsole ??
    (workspaceCwd && contextOpenPrConsole
      ? (pr: DaemonSessionPrInfo) =>
          contextOpenPrConsole({
            number: pr.number,
            url: pr.url,
            workspaceCwd,
          })
      : undefined);
  const openExternalLink = useExternalLinkOpener();
  const autofixPr = useAutofixPrOptional();
  const hoverSuppressed = useContext(SidebarHoverSuppressionContext);
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const dismissSelf = useCallback(() => setTooltipOpen(false), []);
  useEffect(() => {
    if (hoverSuppressed) setTooltipOpen(false);
  }, [hoverSuppressed]);
  const inDetailsAnchor = useContext(PrBadgeInDetailsAnchor);
  useEffect(() => {
    if (!inDetailsAnchor) return subscribePrBadgeTooltipDismiss(dismissSelf);
    return undefined;
  }, [dismissSelf, inDetailsAnchor]);
  useSyncExternalStore(
    subscribePrAttentionAck,
    getPrAttentionAckVersion,
    getPrAttentionAckVersion,
  );
  // Deduplicating canonicalizes every binding URL, so it runs once per
  // binding list, not once per render: the partition, the primary PR and the
  // attention baseline all read this one set.
  const openable = useMemo(() => openableSessionPrs(prs), [prs]);
  const { active, terminal } = useMemo(
    () => partitionOpenableSessionPrs(openable),
    [openable],
  );
  const ordered = [...active, ...terminal];
  const primary = ordered[0];
  useEffect(() => {
    // Baseline every bound openable PR at list render time so non-primary PRs
    // also detect later comments before the details popover is first opened.
    for (const entry of openable) {
      ensurePrAttentionBaseline(sessionId, entry);
    }
  }, [sessionId, openable]);
  if (!primary) return null;
  const multiple = ordered.length > 1;
  const otherPrs = ordered.slice(1);
  const otherActivePrs = active.length > 0 ? active.slice(1) : [];
  const otherTerminalPrs = active.length > 0 ? terminal : terminal.slice(1);
  const showTerminalIndividually =
    otherTerminalPrs.length <= TOOLTIP_MAX_INDIVIDUAL_TERMINAL_PRS;
  const listedOtherPrs = showTerminalIndividually ? otherPrs : otherActivePrs;
  const collapsedOtherTerminalCount = showTerminalIndividually
    ? 0
    : otherTerminalPrs.length;
  const label = multiple
    ? t('sidebar.sessionPrMultiple', {
        number: primary.number,
        count: ordered.length,
      })
    : t('sidebar.sessionPr', { number: primary.number });
  const attention = derivePrAttention(sessionId, primary);
  const stateSuffix = sessionPrStateLabel(t, primary.state, attention.isDraft);
  const watch = describeSessionWatch(autofixPr, ordered, t, compact);
  const described = describePrAttention(attention, t);
  const ariaParts = [
    label,
    stateSuffix,
    watch?.label,
    ...described.ariaLabels,
  ].filter(Boolean);
  const tooltipHeading = [label, stateSuffix, watch?.detail]
    .filter(Boolean)
    .join(' · ');
  const hasDetails =
    described.items.length > 0 || described.metaLines.length > 0;
  // The button branch has no href, so middle-click and modified-click open the
  // PR explicitly. The desktop opener returns false outside the packaged shell,
  // where the browser must open the tab itself.
  const openPrInNewTab = () => {
    const openedByShell = openExternalLink(undefined, primary.url, {
      onOpened: () => acknowledgePrAttention(sessionId, primary),
    });
    if (openedByShell) return;
    window.open(primary.url, '_blank', 'noopener,noreferrer');
    acknowledgePrAttention(sessionId, primary);
  };
  const badgeClassName = [
    styles.sessionPrBadge,
    compact ? styles.sessionPrBadgeCompact : undefined,
    compact &&
    primary.state === 'open' &&
    !attention.isDraft &&
    hasVisiblePrAttention(attention)
      ? styles.openWithSignals
      : undefined,
    watchIconOnly ? styles.sessionPrBadgeWatchIconOnly : undefined,
  ]
    .filter(Boolean)
    .join(' ');
  const badgeBody = (
    <>
      <SessionPrStateIcon state={primary.state} isDraft={attention.isDraft} />#
      {primary.number}
      {multiple ? ` +${ordered.length - 1}` : ''}
      {watch?.signal}
      <PrAttentionSignals attention={attention} />
    </>
  );
  const badge =
    onActivate || resolvedOpenPrConsole ? (
      <button
        type="button"
        className={badgeClassName}
        data-web-shell-pr-badge=""
        data-web-shell-pr-open-console={resolvedOpenPrConsole ? '' : undefined}
        aria-label={ariaParts.join(' · ')}
        aria-haspopup="dialog"
        {...(tabIndex !== undefined ? { tabIndex } : {})}
        onClick={(event) => {
          event.stopPropagation();
          if (inDetailsAnchor) dismissSessionDetailsHover();
          dismissSelf();
          // A desktop mouse in a narrow drawer still means "open in a new
          // tab" with a modifier held; the button has no href to honor it.
          if (
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          ) {
            openPrInNewTab();
            return;
          }
          if (onActivate) {
            onActivate(event.currentTarget);
            return;
          }
          event.preventDefault();
          const handled = resolvedOpenPrConsole?.(primary);
          if (handled === false) {
            openPrInNewTab();
            return;
          }
          acknowledgePrAttention(sessionId, primary);
        }}
        onAuxClick={(event) => {
          if (event.button !== 1) return;
          event.stopPropagation();
          openPrInNewTab();
        }}
        onDoubleClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.stopPropagation();
          }
        }}
      >
        {badgeBody}
      </button>
    ) : (
      <a
        className={badgeClassName}
        data-web-shell-pr-badge=""
        href={primary.url}
        target="_blank"
        rel="noreferrer"
        aria-label={ariaParts.join(' · ')}
        {...(tabIndex !== undefined ? { tabIndex } : {})}
        onClick={(event) => {
          event.stopPropagation();
          if (inDetailsAnchor) dismissSessionDetailsHover();
          // Acknowledge only once the PR is actually opened: the desktop opener
          // is async and can fail (it toasts), and clearing the badge on a
          // failed open would lose the signal with no way to get it back.
          const openedByShell = openExternalLink(event, primary.url, {
            onOpened: () => acknowledgePrAttention(sessionId, primary),
          });
          if (!openedByShell) acknowledgePrAttention(sessionId, primary);
        }}
        onAuxClick={(event) => {
          // Middle-click / "open link in new tab" opens the PR without a click
          // event, so it acknowledges too.
          if (event.button !== 1) return;
          event.stopPropagation();
          acknowledgePrAttention(sessionId, primary);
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
        {badgeBody}
      </a>
    );
  if (inDetailsAnchor) return badge;
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip
        open={hoverSuppressed ? false : tooltipOpen}
        onOpenChange={(nextOpen) => {
          if (hoverSuppressed) {
            setTooltipOpen(false);
            return;
          }
          if (nextOpen) {
            dismissPrBadgeTooltips(dismissSelf);
            dismissSessionDetailsHover();
          }
          setTooltipOpen(nextOpen);
        }}
      >
        <TooltipTrigger asChild>{badge}</TooltipTrigger>
        <TooltipContent
          side="top"
          sideOffset={6}
          collisionPadding={8}
          className={styles.prTooltipContent}
          data-web-shell-pr-badge-tooltip-content=""
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <div
            className={styles.prTooltipBody}
            data-web-shell-pr-badge-tooltip=""
          >
            <div className={styles.prTooltipHeader}>
              <SessionPrStateIcon
                state={primary.state}
                isDraft={attention.isDraft}
              />
              <span className={styles.prTooltipTitle}>{tooltipHeading}</span>
            </div>
            {!multiple ? (
              <div className={styles.prTooltipUrl}>{primary.url}</div>
            ) : null}
            {hasDetails ? (
              <>
                <div className={styles.prTooltipDivider} />
                <PrAttentionDetailList described={described} />
              </>
            ) : null}
            {otherPrs.length > 0 ? (
              <>
                <div className={styles.prTooltipDivider} />
                <PrTooltipOtherPrs
                  sessionId={sessionId}
                  entries={listedOtherPrs}
                  collapsedTerminalCount={collapsedOtherTerminalCount}
                />
              </>
            ) : null}
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
