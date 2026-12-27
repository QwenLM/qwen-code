/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonGitHubPrSummaryRecentComment,
  DaemonGitHubPrUnresolvedThread,
  DaemonGitHubPrVerificationReport,
  DaemonGitHubPrVerificationStatus,
  DaemonGitHubPullRequestDiscussion,
} from '@qwen-code/sdk/daemon';
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  CornerDownLeftIcon,
  ExternalLinkIcon,
  GitPullRequestIcon,
  HelpCircleIcon,
  Loader2Icon,
  MessageSquareIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  XCircleIcon,
  XIcon,
} from 'lucide-react';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { useIsLargeScreen } from '../../hooks/useIsLargeScreen';
import { MODEL_SHEET_QUERY } from '../../hooks/useIsTouchComposer';
import { useI18n } from '../../i18n';
import { isExternalOpenUrl } from '../../utils/externalOpen';
import { Markdown } from '../messages/Markdown';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '../ui/dialog';
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
} from '../ui/drawer';
import { Skeleton } from '../ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import {
  formatShortSha,
  formatThreadPrefillPrompt,
  formatVerificationPrefillPrompt,
  selectInitialPrDiscussionTab,
  type PrDiscussionTab,
} from './pr-discussion-utils';
import styles from './PrDiscussionSheet.module.css';

const KNOWN_REVIEW_STATES = new Set([
  'APPROVED',
  'CHANGES_REQUESTED',
  'COMMENTED',
  'DISMISSED',
  'PENDING',
]);

export interface PrDiscussionSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  prNumber: number;
  prUrl: string;
  loading: boolean;
  refreshing?: boolean;
  error?: string | null;
  available?: boolean;
  discussion?: DaemonGitHubPullRequestDiscussion | null;
  onRefresh?: () => void;
  onPrefillPrompt?: (prompt: string) => void;
}

function formatIsoDisplay(iso: string, language: string): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  try {
    return new Date(ts).toLocaleString(language, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function verificationStatusBadgeProps(
  status: DaemonGitHubPrVerificationStatus,
): {
  variant: 'default' | 'secondary' | 'destructive' | 'outline';
  className: string;
  Icon: typeof CheckCircle2Icon;
} {
  switch (status) {
    case 'passed':
      return {
        variant: 'secondary',
        className:
          'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
        Icon: CheckCircle2Icon,
      };
    case 'passed_with_findings':
      return {
        variant: 'secondary',
        className:
          'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
        Icon: AlertTriangleIcon,
      };
    case 'failed':
      return {
        variant: 'destructive',
        className: '',
        Icon: XCircleIcon,
      };
    case 'running':
      return {
        variant: 'secondary',
        className:
          'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300',
        Icon: Loader2Icon,
      };
    case 'inconclusive':
    case 'incomplete':
      return {
        variant: 'outline',
        className:
          'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300',
        Icon: HelpCircleIcon,
      };
  }
}

function ExternalGitHubButton({
  url,
  label,
  ariaLabel,
  testId,
  compact = false,
  iconOnlyOnMobile = false,
  touchTarget = false,
}: {
  url: string;
  label: string;
  ariaLabel?: string;
  testId?: string;
  compact?: boolean;
  iconOnlyOnMobile?: boolean;
  touchTarget?: boolean;
}) {
  const openExternalLink = useExternalLinkOpener();
  if (!isExternalOpenUrl(url)) return null;
  const resolvedAriaLabel = ariaLabel ?? label;
  return (
    <Button
      asChild
      variant="outline"
      size={compact ? 'xs' : 'sm'}
      className={`gap-1.5 ${
        touchTarget
          ? iconOnlyOnMobile
            ? 'min-h-11 max-sm:min-w-11'
            : 'min-h-11'
          : 'max-md:min-h-11'
      }`}
    >
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={resolvedAriaLabel}
        title={resolvedAriaLabel}
        className="!no-underline !text-foreground"
        data-testid={testId}
        onClick={(event) => {
          openExternalLink(event, url);
        }}
      >
        <ExternalLinkIcon className="size-3.5 shrink-0" aria-hidden="true" />
        <span className={iconOnlyOnMobile ? 'max-sm:sr-only' : undefined}>
          {label}
        </span>
      </a>
    </Button>
  );
}

function VerificationTabPanel({
  discussion,
  report,
  touchTarget,
  onPrefillPrompt,
}: {
  discussion: DaemonGitHubPullRequestDiscussion;
  report: DaemonGitHubPrVerificationReport | undefined;
  touchTarget: boolean;
  onPrefillPrompt?: (prompt: string) => void;
}) {
  const { t, language } = useI18n();

  if (!report) {
    return (
      <div
        data-testid="pr-discussion-verification-empty"
        className="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground"
      >
        <ShieldAlertIcon className="size-5 opacity-70" aria-hidden="true" />
        <p>
          {discussion.verificationReportWindowTruncated
            ? t('prDiscussion.verification.emptyWindowTruncated')
            : t('prDiscussion.verification.empty')}
        </p>
        <ExternalGitHubButton
          url={discussion.url}
          label={t('prDiscussion.openOnGitHub')}
          compact
          touchTarget={touchTarget}
        />
      </div>
    );
  }

  const { variant, className, Icon } = verificationStatusBadgeProps(
    report.status,
  );
  const statusLabel = t(`prDiscussion.verification.status.${report.status}`);
  const reasonLabel = report.reason
    ? t(`prDiscussion.verification.reason.${report.reason}`)
    : undefined;
  const reportShortSha = formatShortSha(report.headSha);
  const prShortSha = formatShortSha(discussion.headSha);
  const metricLines: Array<readonly [string, string]> = [];
  if (report.assertionsSummary) {
    metricLines.push(['assertions', report.assertionsSummary]);
  }
  if (report.targetedGatesSummary) {
    metricLines.push(['gates', report.targetedGatesSummary]);
  }
  if (report.flakinessGateSummary) {
    metricLines.push(['flakiness', report.flakinessGateSummary]);
  }

  return (
    <div
      data-testid="pr-discussion-verification-panel"
      className="min-w-0 space-y-3"
    >
      <div className="rounded-lg border border-border bg-card p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant={variant}
              className={className}
              data-testid="pr-discussion-verification-status"
            >
              <Icon
                className={`size-3.5 ${report.status === 'running' ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>{statusLabel}</span>
            </Badge>
            {reasonLabel ? (
              <Badge
                variant="outline"
                data-testid="pr-discussion-verification-reason"
              >
                {reasonLabel}
              </Badge>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {report.author ? <span>@{report.author}</span> : null}
            {report.createdAt ? (
              <span>{formatIsoDisplay(report.createdAt, language)}</span>
            ) : null}
          </div>
        </div>

        {report.matchesHead && prShortSha ? (
          <p className="mt-2 text-xs text-muted-foreground">
            {t('prDiscussion.verification.headMatch', { sha: prShortSha })}
          </p>
        ) : !report.matchesHead && reportShortSha && prShortSha ? (
          <div
            data-testid="pr-discussion-verification-head-mismatch"
            className="mt-2 flex items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-800 dark:text-amber-200"
          >
            <AlertTriangleIcon
              className="size-3.5 shrink-0"
              aria-hidden="true"
            />
            <span>
              {t('prDiscussion.verification.headMismatch', {
                reportSha: reportShortSha,
                headSha: prShortSha,
              })}
            </span>
          </div>
        ) : !reportShortSha ? (
          <p
            data-testid="pr-discussion-verification-head-unrecorded"
            className="mt-2 text-xs text-muted-foreground"
          >
            {t('prDiscussion.verification.headUnrecorded')}
          </p>
        ) : null}

        {metricLines.length > 0 ? (
          <ul className="mt-2.5 space-y-1 rounded-md bg-muted/50 px-2.5 py-2 text-xs text-foreground/90">
            {metricLines.map(([key, line]) => (
              <li key={key} className="[overflow-wrap:anywhere]">
                {line}
              </li>
            ))}
          </ul>
        ) : null}

        <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
          <ExternalGitHubButton
            url={report.url || discussion.url}
            label={t('prDiscussion.openOnGitHub')}
            ariaLabel={t('prDiscussion.openOnGitHubItem', {
              item: t('prDiscussion.tabs.verification'),
            })}
            compact
            touchTarget={touchTarget}
          />
          {onPrefillPrompt ? (
            <Button
              type="button"
              size="xs"
              variant="secondary"
              aria-label={t('prDiscussion.prefill.buttonItem', {
                item: t('prDiscussion.tabs.verification'),
              })}
              className={`gap-1.5 ${touchTarget ? 'min-h-11' : 'max-md:min-h-11'}`}
              data-testid="pr-discussion-prefill-verification"
              onClick={() =>
                onPrefillPrompt(formatVerificationPrefillPrompt(discussion, t))
              }
            >
              <CornerDownLeftIcon
                className="size-3.5 shrink-0"
                aria-hidden="true"
              />
              <span>{t('prDiscussion.prefill.button')}</span>
            </Button>
          ) : null}
        </div>
      </div>

      {report.summaryMarkdown ? (
        <section className="rounded-lg border border-border bg-card p-3.5">
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {t('prDiscussion.verification.summaryHeading')}
          </h3>
          <div className={styles.markdownBody}>
            <Markdown content={report.summaryMarkdown} tableMode="basic" />
          </div>
        </section>
      ) : null}

      {report.findingsMarkdown ? (
        <section
          data-testid="pr-discussion-verification-findings"
          className="rounded-lg border border-border bg-card p-3.5"
        >
          <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {t('prDiscussion.verification.findingsHeading')}
          </h3>
          <div className={styles.markdownBody}>
            <Markdown content={report.findingsMarkdown} tableMode="basic" />
          </div>
        </section>
      ) : null}

      {report.truncated ? (
        <div
          data-testid="pr-discussion-verification-truncated"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
        >
          <span>{t('prDiscussion.verification.truncated')}</span>
          <ExternalGitHubButton
            url={report.url || discussion.url}
            label={t('prDiscussion.openOnGitHub')}
            compact
            touchTarget={touchTarget}
          />
        </div>
      ) : null}
    </div>
  );
}

function ThreadsTabPanel({
  discussion,
  threads,
  touchTarget,
  onPrefillPrompt,
}: {
  discussion: DaemonGitHubPullRequestDiscussion;
  threads: readonly DaemonGitHubPrUnresolvedThread[];
  touchTarget: boolean;
  onPrefillPrompt?: (prompt: string) => void;
}) {
  const { t, language } = useI18n();

  if (threads.length === 0) {
    return (
      <div
        data-testid="pr-discussion-threads-empty"
        className="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground"
      >
        <CheckCircle2Icon className="size-5 opacity-70" aria-hidden="true" />
        <p>
          {discussion.unresolvedThreadsWindowTruncated
            ? t('prDiscussion.threads.emptyWindowTruncated')
            : t('prDiscussion.threads.empty')}
        </p>
        {discussion.unresolvedThreadsWindowTruncated ? (
          <ExternalGitHubButton
            url={discussion.url}
            label={t('prDiscussion.openOnGitHub')}
            compact
            touchTarget={touchTarget}
          />
        ) : null}
      </div>
    );
  }

  const slicedByCap = threads.length < discussion.totalUnresolvedThreads;
  const windowTruncated = discussion.unresolvedThreadsWindowTruncated;
  let truncationNotice: string | null = null;
  if (slicedByCap && windowTruncated) {
    truncationNotice = t('prDiscussion.threads.truncated', {
      shown: threads.length,
      total: discussion.totalUnresolvedThreads,
    });
  } else if (slicedByCap) {
    truncationNotice = t('prDiscussion.threads.capped', {
      shown: threads.length,
      total: discussion.totalUnresolvedThreads,
    });
  } else if (windowTruncated) {
    truncationNotice = t('prDiscussion.threads.windowTruncated', {
      shown: threads.length,
    });
  } else if (discussion.unresolvedThreadsTruncated) {
    truncationNotice = t('prDiscussion.threads.windowTruncated', {
      shown: threads.length,
    });
  }

  return (
    <div
      data-testid="pr-discussion-threads-panel"
      className="min-w-0 space-y-3"
    >
      {truncationNotice ? (
        <div
          data-testid="pr-discussion-threads-truncated"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
        >
          <span>{truncationNotice}</span>
          <ExternalGitHubButton
            url={discussion.url}
            label={t('prDiscussion.openOnGitHub')}
            compact
            touchTarget={touchTarget}
          />
        </div>
      ) : null}

      {threads.map((thread) => {
        const location =
          thread.line !== null ? `${thread.path}:${thread.line}` : thread.path;
        const itemLabel = location || thread.id;
        return (
          <article
            key={thread.id}
            data-testid={`pr-discussion-thread-${thread.id}`}
            className="min-w-0 rounded-lg border border-border bg-card p-3.5"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-1 space-y-1">
                <div
                  className={`${styles.monoPath} text-xs font-medium text-foreground`}
                >
                  {location || discussion.url}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {thread.severity ? (
                    <Badge
                      variant={
                        thread.severity === 'critical'
                          ? 'destructive'
                          : 'secondary'
                      }
                    >
                      {t(`prDiscussion.threads.severity.${thread.severity}`)}
                    </Badge>
                  ) : null}
                  {thread.isOutdated ? (
                    <Badge variant="outline">
                      {t('prDiscussion.threads.outdated')}
                    </Badge>
                  ) : null}
                  {thread.commentCount > 1 ? (
                    <Badge variant="outline">
                      {t('prDiscussion.threads.commentCount', {
                        count: thread.commentCount,
                      })}
                    </Badge>
                  ) : null}
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                <ExternalGitHubButton
                  url={thread.url || discussion.url}
                  label={t('prDiscussion.openOnGitHub')}
                  ariaLabel={t('prDiscussion.openOnGitHubItem', {
                    item: itemLabel,
                  })}
                  compact
                  touchTarget={touchTarget}
                />
                {onPrefillPrompt ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    aria-label={t('prDiscussion.prefill.buttonItem', {
                      item: itemLabel,
                    })}
                    className={`gap-1 ${touchTarget ? 'min-h-11' : 'max-md:min-h-11'}`}
                    data-testid={`pr-discussion-prefill-thread-${thread.id}`}
                    onClick={() =>
                      onPrefillPrompt(
                        formatThreadPrefillPrompt(discussion, thread, t),
                      )
                    }
                  >
                    <CornerDownLeftIcon
                      className="size-3.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span>{t('prDiscussion.prefill.button')}</span>
                  </Button>
                ) : null}
              </div>
            </div>

            <div className="mt-2.5 space-y-2">
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span className="font-medium text-foreground/85">
                  {thread.firstComment.author
                    ? `@${thread.firstComment.author}`
                    : '—'}
                </span>
                {thread.firstComment.createdAt ? (
                  <span>
                    {formatIsoDisplay(thread.firstComment.createdAt, language)}
                  </span>
                ) : null}
              </div>
              <div className={styles.markdownBody}>
                <Markdown
                  content={thread.firstComment.body}
                  tableMode="basic"
                />
              </div>
              {thread.firstComment.truncated ? (
                <p className="text-xs text-muted-foreground">
                  {t('prDiscussion.threads.commentTruncated')}
                </p>
              ) : null}

              {thread.latestComment ? (
                <div className="mt-2 rounded-md border border-border/80 bg-muted/40 p-2.5">
                  <div className="mb-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span className="font-medium">
                      {t('prDiscussion.threads.latestReply')}
                    </span>
                    <span className="font-medium text-foreground/85">
                      {thread.latestComment.author
                        ? `@${thread.latestComment.author}`
                        : '—'}
                    </span>
                    {thread.latestComment.createdAt ? (
                      <span>
                        {formatIsoDisplay(
                          thread.latestComment.createdAt,
                          language,
                        )}
                      </span>
                    ) : null}
                  </div>
                  <div className={styles.markdownBody}>
                    <Markdown
                      content={thread.latestComment.body}
                      tableMode="basic"
                    />
                  </div>
                  {thread.latestComment.truncated ? (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {t('prDiscussion.threads.commentTruncated')}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          </article>
        );
      })}
    </div>
  );
}

function CommentsTabPanel({
  discussion,
  comments,
  touchTarget,
}: {
  discussion: DaemonGitHubPullRequestDiscussion;
  comments: readonly DaemonGitHubPrSummaryRecentComment[];
  touchTarget: boolean;
}) {
  const { t, language } = useI18n();

  if (comments.length === 0) {
    return (
      <div
        data-testid="pr-discussion-comments-empty"
        className="flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground"
      >
        <MessageSquareIcon className="size-5 opacity-70" aria-hidden="true" />
        <p>{t('prDiscussion.comments.empty')}</p>
      </div>
    );
  }

  return (
    <div
      data-testid="pr-discussion-comments-panel"
      className="min-w-0 space-y-3"
    >
      {discussion.recentCommentsTruncated ? (
        <div
          data-testid="pr-discussion-comments-truncated"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
        >
          <span>{t('prDiscussion.comments.truncated')}</span>
          <ExternalGitHubButton
            url={discussion.url}
            label={t('prDiscussion.openOnGitHub')}
            compact
            touchTarget={touchTarget}
          />
        </div>
      ) : null}

      {comments.map((comment) => {
        const kindLabel = t(`prDiscussion.comments.kind.${comment.kind}`);
        const reviewStateLabel = comment.reviewState
          ? KNOWN_REVIEW_STATES.has(comment.reviewState)
            ? t(`prDiscussion.comments.reviewState.${comment.reviewState}`)
            : comment.reviewState
          : undefined;
        const itemLabel = comment.author
          ? `@${comment.author} · ${kindLabel}`
          : kindLabel;
        return (
          <article
            key={comment.id}
            data-testid={`pr-discussion-comment-${comment.id}`}
            className="min-w-0 rounded-lg border border-border bg-card p-3.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <Badge
                  variant={comment.kind === 'verify' ? 'secondary' : 'outline'}
                >
                  {kindLabel}
                </Badge>
                {reviewStateLabel ? (
                  <Badge variant="outline">{reviewStateLabel}</Badge>
                ) : null}
                <span className="font-medium text-foreground">
                  {comment.author ? `@${comment.author}` : '—'}
                </span>
                {comment.createdAt ? (
                  <span className="text-muted-foreground">
                    {formatIsoDisplay(comment.createdAt, language)}
                  </span>
                ) : null}
              </div>
              <ExternalGitHubButton
                url={comment.url || discussion.url}
                label={t('prDiscussion.openOnGitHub')}
                ariaLabel={t('prDiscussion.openOnGitHubItem', {
                  item: itemLabel,
                })}
                compact
                touchTarget={touchTarget}
              />
            </div>
            <div className={`mt-2 ${styles.markdownBody}`}>
              <Markdown content={comment.body} tableMode="basic" />
            </div>
            {comment.truncated ? (
              <p className="mt-1.5 text-xs text-muted-foreground">
                {t('prDiscussion.comments.commentTruncated')}
              </p>
            ) : null}
          </article>
        );
      })}
    </div>
  );
}

export function PrDiscussionSheet({
  open,
  onOpenChange,
  prNumber,
  prUrl,
  loading,
  refreshing = false,
  error,
  available = true,
  discussion,
  onRefresh,
  onPrefillPrompt,
}: PrDiscussionSheetProps) {
  const { t } = useI18n();
  const mobile = useIsLargeScreen(MODEL_SHEET_QUERY);
  const [activeTab, setActiveTab] = useState<PrDiscussionTab>('verification');
  const initializedKeyRef = useRef<string | null>(null);
  const scrollRegionRef = useRef<HTMLDivElement | null>(null);

  const selectionKey = discussion
    ? `${discussion.number}:${discussion.url}`
    : null;

  useEffect(() => {
    if (!open) {
      initializedKeyRef.current = null;
      return;
    }
    if (
      discussion &&
      selectionKey &&
      initializedKeyRef.current !== selectionKey
    ) {
      initializedKeyRef.current = selectionKey;
      setActiveTab(selectInitialPrDiscussionTab(discussion));
    }
  }, [open, discussion, selectionKey]);

  const handleTabChange = (nextTab: string) => {
    setActiveTab(nextTab as PrDiscussionTab);
    if (scrollRegionRef.current) {
      scrollRegionRef.current.scrollTop = 0;
    }
  };

  const effectiveTitle = discussion?.title || '';
  const effectiveUrl = discussion?.url || prUrl;
  const shortHead = formatShortSha(discussion?.headSha);
  const busy = loading || refreshing;

  const Heading = mobile ? DrawerTitle : DialogTitle;
  const Description = mobile ? DrawerDescription : DialogDescription;

  const tabCounts = useMemo(
    () => ({
      verification: discussion?.verificationReport ? 1 : 0,
      threads: discussion?.totalUnresolvedThreads ?? 0,
      comments: discussion?.recentComments.length ?? 0,
    }),
    [discussion],
  );

  const body = (
    <div
      data-testid="pr-discussion-sheet"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div className="shrink-0 space-y-1.5 border-b border-border px-4 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <GitPullRequestIcon
              className="size-4 shrink-0 text-muted-foreground"
              aria-hidden="true"
            />
            <Heading className="truncate text-base font-semibold leading-snug">
              {t('prDiscussion.title', { number: prNumber })}
            </Heading>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {onRefresh ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={`gap-1.5 ${mobile ? 'min-h-11 min-w-11' : 'max-md:min-h-11 max-sm:min-w-11'}`}
                disabled={busy}
                aria-busy={busy}
                aria-label={
                  busy
                    ? t('prDiscussion.refreshing')
                    : t('prDiscussion.refresh')
                }
                data-testid="pr-discussion-refresh"
                onClick={onRefresh}
              >
                <RefreshCwIcon
                  className={`size-3.5 shrink-0 ${busy ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span className="max-sm:sr-only">
                  {busy
                    ? t('prDiscussion.refreshing')
                    : t('prDiscussion.refresh')}
                </span>
              </Button>
            ) : null}
            <ExternalGitHubButton
              url={effectiveUrl}
              label={t('prDiscussion.openOnGitHub')}
              testId="pr-discussion-open-github"
              iconOnlyOnMobile
              touchTarget={mobile}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className={mobile ? 'size-11' : 'size-9 max-md:size-11'}
              aria-label={t('prDiscussion.close')}
              data-testid="pr-discussion-close"
              onClick={() => onOpenChange(false)}
            >
              <XIcon className="size-4" aria-hidden="true" />
            </Button>
          </div>
        </div>
        {(discussion || effectiveTitle) && (
          <div className="space-y-1">
            {discussion ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline">
                  {t(`prDiscussion.state.${discussion.state}`)}
                </Badge>
                {discussion.reviewDecision ? (
                  <Badge
                    variant={
                      discussion.reviewDecision === 'changes_requested'
                        ? 'destructive'
                        : 'secondary'
                    }
                  >
                    {t(
                      `prDiscussion.reviewDecision.${discussion.reviewDecision}`,
                    )}
                  </Badge>
                ) : null}
                {shortHead ? (
                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                    {shortHead}
                  </span>
                ) : null}
              </div>
            ) : null}
            <Description
              title={effectiveTitle || undefined}
              className={
                effectiveTitle
                  ? 'truncate text-xs text-muted-foreground'
                  : 'sr-only'
              }
            >
              {effectiveTitle ||
                t('prDiscussion.inspectHint', { number: prNumber })}
            </Description>
          </div>
        )}
        {!discussion && !effectiveTitle && (
          <Description className="sr-only">
            {t('prDiscussion.inspectHint', { number: prNumber })}
          </Description>
        )}
      </div>

      {busy && !discussion ? (
        <div
          data-testid="pr-discussion-loading"
          className={`${styles.scrollRegion} space-y-3 p-4`}
          aria-busy="true"
        >
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
            <span>{t('prDiscussion.loading')}</span>
          </div>
          <Skeleton className="h-24 w-full rounded-lg" />
          <Skeleton className="h-32 w-full rounded-lg" />
        </div>
      ) : error && !discussion ? (
        <div
          data-testid="pr-discussion-error"
          role="alert"
          className={`${styles.scrollRegion} flex flex-col items-center justify-center gap-3 p-6 text-center`}
        >
          <XCircleIcon className="size-6 text-destructive" aria-hidden="true" />
          <p className="text-sm font-medium text-foreground">
            {t('prDiscussion.loadFailed')}
          </p>
          <p className="max-w-md text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {error}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {onRefresh ? (
              <Button
                type="button"
                size="sm"
                variant="default"
                className={mobile ? 'min-h-11' : 'max-md:min-h-11'}
                data-testid="pr-discussion-retry"
                onClick={onRefresh}
              >
                {t('prDiscussion.retry')}
              </Button>
            ) : null}
            <ExternalGitHubButton
              url={effectiveUrl}
              label={t('prDiscussion.openOnGitHub')}
              touchTarget={mobile}
            />
          </div>
        </div>
      ) : available === false ? (
        <div
          data-testid="pr-discussion-unavailable"
          className={`${styles.scrollRegion} flex flex-col items-center justify-center gap-3 p-6 text-center`}
        >
          <AlertTriangleIcon
            className="size-6 text-muted-foreground"
            aria-hidden="true"
          />
          <p className="text-sm font-medium text-foreground">
            {t('prDiscussion.unavailableTitle')}
          </p>
          <p className="max-w-md text-xs text-muted-foreground">
            {t('prDiscussion.unavailableDescription')}
          </p>
          <ExternalGitHubButton
            url={effectiveUrl}
            label={t('prDiscussion.openOnGitHub')}
            touchTarget={mobile}
          />
        </div>
      ) : discussion ? (
        <Tabs
          value={activeTab}
          onValueChange={handleTabChange}
          className="flex min-h-0 min-w-0 flex-1 flex-col gap-0 overflow-hidden"
        >
          <div className="min-w-0 shrink-0 border-b border-border px-4 py-2">
            {error ? (
              <div
                data-testid="pr-discussion-refresh-error"
                role="alert"
                className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
              >
                <span className="[overflow-wrap:anywhere]">
                  {t('prDiscussion.loadFailed')}: {error}
                </span>
                {onRefresh ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className={mobile ? 'min-h-11 px-3' : 'max-md:min-h-11'}
                    data-testid="pr-discussion-refresh-retry"
                    onClick={onRefresh}
                  >
                    {t('prDiscussion.retry')}
                  </Button>
                ) : null}
              </div>
            ) : null}
            <TabsList
              className={
                mobile
                  ? 'h-[52px]! w-full max-w-full justify-start overflow-x-auto'
                  : 'w-full max-w-full justify-start overflow-x-auto max-md:h-[52px]!'
              }
            >
              <TabsTrigger
                value="verification"
                className="flex-1 shrink-0"
                data-testid="pr-discussion-tab-verification"
              >
                <span>{t('prDiscussion.tabs.verification')}</span>
                {tabCounts.verification > 0 ? (
                  <Badge variant="secondary" className="h-4 px-1 text-[10px]">
                    {tabCounts.verification}
                  </Badge>
                ) : null}
              </TabsTrigger>
              <TabsTrigger
                value="threads"
                className="flex-1 shrink-0"
                data-testid="pr-discussion-tab-threads"
              >
                <span>{t('prDiscussion.tabs.threads')}</span>
                {tabCounts.threads > 0 ? (
                  <Badge variant="secondary" className="h-4 px-1 text-[10px]">
                    {tabCounts.threads}
                  </Badge>
                ) : null}
              </TabsTrigger>
              <TabsTrigger
                value="comments"
                className="flex-1 shrink-0"
                data-testid="pr-discussion-tab-comments"
              >
                <span>{t('prDiscussion.tabs.comments')}</span>
                {tabCounts.comments > 0 ? (
                  <Badge variant="secondary" className="h-4 px-1 text-[10px]">
                    {tabCounts.comments}
                  </Badge>
                ) : null}
              </TabsTrigger>
            </TabsList>
          </div>

          <div
            ref={scrollRegionRef}
            data-testid="pr-discussion-scroll-region"
            className={`${styles.scrollRegion} p-4`}
          >
            <TabsContent value="verification" className="mt-0">
              <VerificationTabPanel
                discussion={discussion}
                report={discussion.verificationReport}
                touchTarget={mobile}
                onPrefillPrompt={onPrefillPrompt}
              />
            </TabsContent>
            <TabsContent value="threads" className="mt-0">
              <ThreadsTabPanel
                discussion={discussion}
                threads={discussion.unresolvedThreads}
                touchTarget={mobile}
                onPrefillPrompt={onPrefillPrompt}
              />
            </TabsContent>
            <TabsContent value="comments" className="mt-0">
              <CommentsTabPanel
                discussion={discussion}
                comments={discussion.recentComments}
                touchTarget={mobile}
              />
            </TabsContent>
          </div>
        </Tabs>
      ) : null}
    </div>
  );

  // Sit above sibling action/details sheets (which use backdrop + 2) so opening
  // the discussion sheet from a mobile overview or sidebar sheet stays on top.
  const overlayZClass =
    'z-[calc(var(--web-shell-dialog-backdrop-z-index,50)+3)]';
  const contentZClass =
    'z-[calc(var(--web-shell-dialog-backdrop-z-index,50)+4)]';

  if (mobile) {
    return (
      <Drawer open={open} onOpenChange={onOpenChange}>
        <DrawerContent
          overlayProps={{ className: overlayZClass }}
          className={`${contentZClass} flex h-[min(90dvh,calc(100dvh-var(--web-shell-visual-viewport-inset-bottom,0px)-16px))]! max-h-[min(92dvh,calc(100dvh-var(--web-shell-visual-viewport-inset-bottom,0px)-16px))]! flex-col overflow-hidden p-0 pb-[env(safe-area-inset-bottom)]`}
        >
          {body}
        </DrawerContent>
      </Drawer>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        overlayProps={{ className: overlayZClass }}
        className={`${contentZClass} flex h-[min(82dvh,calc(88dvh_-_var(--web-shell-visual-viewport-inset-bottom,0px)))] w-[min(92vw,52rem)] max-w-none flex-col overflow-hidden p-0 max-h-[calc(88dvh_-_var(--web-shell-visual-viewport-inset-bottom,0px))] sm:max-w-[52rem]`}
      >
        {body}
      </DialogContent>
    </Dialog>
  );
}
