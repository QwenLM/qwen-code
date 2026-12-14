/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, useState } from 'react';
import {
  AlertTriangleIcon,
  ArchiveIcon,
  CheckCircle2Icon,
  CircleDotIcon,
  CircleXIcon,
  Clock3Icon,
  ExternalLinkIcon,
  FolderIcon,
  GitBranchIcon,
  GitMergeIcon,
  GitPullRequestIcon,
  Loader2Icon,
  MessageSquareIcon,
  MessageSquareWarningIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
} from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { isExternalOpenUrl } from '../../utils/externalOpen';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import { canonicalSessionPrUrl } from '../../utils/pr-command';
import {
  createSessionPrRefreshAction,
  resolveSessionPrWorkspaceScope,
} from '../sidebar/session-pr-refresh';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { PrCloseoutDialog } from './PrCloseoutDialog';
import {
  runBatchPrRefresh,
  type PrCloseoutExecutionResult,
} from './triage-actions';
import {
  PR_TRIAGE_BUCKETS,
  buildPrTriageEntries,
  sanitizeTriageText,
  summarizePrBuckets,
  type PrTriageBucket,
  type PrTriageEntry,
} from './triage-model';
import { useAllWorkspaceTriageSessions } from './use-triage-sessions';

export interface PrTriagePanelProps {
  lockedWorkspaceCwd?: string;
  hideTitle?: boolean;
  onOpenSession: (sessionId: string, workspaceCwd: string) => void;
  onSessionArchived?: (sessionId: string, workspaceCwd: string) => void;
}

type BucketFilter = 'all' | PrTriageBucket;

const BUCKET_DOT_CLASS: Record<PrTriageBucket, string> = {
  ready: 'bg-emerald-500',
  needs_review: 'bg-violet-500',
  ci_failing: 'bg-destructive',
  behind_or_conflict: 'bg-amber-500',
  checks_pending: 'bg-sky-500',
  closeout: 'bg-muted-foreground',
};

const BUCKET_HEADER_CLASS: Record<PrTriageBucket, string> = {
  ready: 'text-emerald-700 dark:text-emerald-300',
  needs_review: 'text-violet-700 dark:text-violet-300',
  ci_failing: 'text-destructive',
  behind_or_conflict: 'text-amber-700 dark:text-amber-300',
  checks_pending: 'text-sky-700 dark:text-sky-300',
  closeout: 'text-muted-foreground',
};

export function PrTriagePanel({
  lockedWorkspaceCwd,
  hideTitle = false,
  onOpenSession,
  onSessionArchived,
}: PrTriagePanelProps) {
  const { t } = useI18n();
  const workspace = useWorkspace();
  const openExternal = useExternalLinkOpener();

  const { sessions, loading, refreshWorkspace } = useAllWorkspaceTriageSessions(
    {
      enabled: true,
      lockedWorkspaceCwd,
    },
  );

  const workspaces = workspace.capabilities?.workspaces;
  const fallbackWorkspaceCwd =
    lockedWorkspaceCwd ||
    workspace.workspaceCwd ||
    workspace.capabilities?.workspaceCwd ||
    '';

  const sessionPrRefreshEnabled = Boolean(
    workspace.capabilities?.features?.includes('session_pr_refresh'),
  );

  const allEntries = useMemo(
    () =>
      buildPrTriageEntries(sessions, {
        workspaces,
        fallbackWorkspaceCwd,
      }),
    [fallbackWorkspaceCwd, sessions, workspaces],
  );

  const [bucketFilter, setBucketFilter] = useState<BucketFilter>('all');
  const [workspaceFilter, setWorkspaceFilter] = useState<string>('all');
  const [refreshingKeys, setRefreshingKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [failedRefreshKeys, setFailedRefreshKeys] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [batchProgress, setBatchProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [batchFailedCount, setBatchFailedCount] = useState(0);
  const [closeoutEntry, setCloseoutEntry] = useState<PrTriageEntry | null>(
    null,
  );

  const workspaceOptions = useMemo(() => {
    const map = new Map<
      string,
      { cwd: string; label: string; count: number }
    >();
    for (const entry of allEntries) {
      if (!entry.workspaceCwd) continue;
      const existing = map.get(entry.workspaceCwd);
      if (existing) {
        existing.count += 1;
      } else {
        map.set(entry.workspaceCwd, {
          cwd: entry.workspaceCwd,
          label: entry.workspaceLabel,
          count: 1,
        });
      }
    }
    return Array.from(map.values()).sort((a, b) =>
      a.label.localeCompare(b.label),
    );
  }, [allEntries]);

  const effectiveWorkspaceFilter =
    lockedWorkspaceCwd ||
    (workspaceFilter !== 'all' &&
    workspaceOptions.some((opt) => opt.cwd === workspaceFilter)
      ? workspaceFilter
      : 'all');

  const workspaceScopedEntries = useMemo(() => {
    if (effectiveWorkspaceFilter === 'all') return allEntries;
    return allEntries.filter(
      (entry) => entry.workspaceCwd === effectiveWorkspaceFilter,
    );
  }, [allEntries, effectiveWorkspaceFilter]);

  const bucketCounts = useMemo(
    () => summarizePrBuckets(workspaceScopedEntries),
    [workspaceScopedEntries],
  );

  const visibleEntries = useMemo(() => {
    if (bucketFilter === 'all') return workspaceScopedEntries;
    return workspaceScopedEntries.filter(
      (entry) => entry.bucket === bucketFilter,
    );
  }, [bucketFilter, workspaceScopedEntries]);

  const handleRefreshOne = useCallback(
    async (entry: PrTriageEntry) => {
      if (!sessionPrRefreshEnabled) return;
      const scope = resolveSessionPrWorkspaceScope({
        sessionWorkspaceCwd: entry.workspaceCwd,
        workspaces,
        primaryWorkspaceCwd: workspace.capabilities?.workspaceCwd,
        lockedWorkspaceCwd,
      });
      const action = createSessionPrRefreshAction(
        {
          scope,
          client: workspace.client,
          sessionPrRefreshEnabled,
          standalone: false,
          refreshWorkspace,
        },
        entry.sessionId,
      );
      if (!action) {
        setFailedRefreshKeys((prev) => new Set(prev).add(entry.key));
        return;
      }
      setRefreshingKeys((prev) => new Set(prev).add(entry.key));
      setFailedRefreshKeys((prev) => {
        if (!prev.has(entry.key)) return prev;
        const next = new Set(prev);
        next.delete(entry.key);
        return next;
      });
      try {
        await action(entry.pr);
      } catch {
        setFailedRefreshKeys((prev) => new Set(prev).add(entry.key));
      } finally {
        setRefreshingKeys((prev) => {
          const next = new Set(prev);
          next.delete(entry.key);
          return next;
        });
      }
    },
    [
      lockedWorkspaceCwd,
      refreshWorkspace,
      sessionPrRefreshEnabled,
      workspace.capabilities,
      workspace.client,
      workspaces,
    ],
  );

  const handleRefreshAll = useCallback(async () => {
    if (
      !sessionPrRefreshEnabled ||
      batchProgress ||
      visibleEntries.length === 0
    )
      return;
    setBatchFailedCount(0);
    setFailedRefreshKeys(new Set());
    setBatchProgress({ done: 0, total: visibleEntries.length });
    try {
      const result = await runBatchPrRefresh({
        entries: visibleEntries,
        client: workspace.client,
        capabilities: workspace.capabilities,
        workspaces,
        lockedWorkspaceCwd,
        sessionPrRefreshEnabled,
        onRefreshWorkspace: refreshWorkspace,
        onProgress: (done, total) => setBatchProgress({ done, total }),
      });
      if (result.failedKeys.length > 0) {
        setFailedRefreshKeys(new Set(result.failedKeys));
        setBatchFailedCount(result.failedKeys.length);
      }
    } finally {
      setBatchProgress(null);
    }
  }, [
    batchProgress,
    lockedWorkspaceCwd,
    refreshWorkspace,
    sessionPrRefreshEnabled,
    visibleEntries,
    workspace.capabilities,
    workspace.client,
    workspaces,
  ]);

  const handleCloseoutCompleted = useCallback(
    (entry: PrTriageEntry, result: PrCloseoutExecutionResult) => {
      if (entry.workspaceCwd) {
        refreshWorkspace(entry.workspaceCwd);
      }
      if (result.archive.code === 'archived') {
        onSessionArchived?.(entry.sessionId, entry.workspaceCwd);
      }
    },
    [onSessionArchived, refreshWorkspace],
  );

  const renderSignals = (entry: PrTriageEntry) => {
    const { pr, attention, hasConflict } = entry;
    const pills: React.ReactNode[] = [];

    if (pr.state === 'merged') {
      pills.push(
        <Badge
          key="merged"
          variant="outline"
          className="border-violet-500/40 bg-violet-500/12 text-violet-800 dark:text-violet-200"
        >
          <GitMergeIcon aria-hidden="true" />
          <span>{t('triage.panel.stateMerged')}</span>
        </Badge>,
      );
    } else if (pr.state === 'closed') {
      pills.push(
        <Badge key="closed" variant="secondary">
          <CircleXIcon aria-hidden="true" />
          <span>{t('triage.panel.stateClosed')}</span>
        </Badge>,
      );
    } else {
      if (attention.isMergeReady) {
        pills.push(
          <Badge
            key="ready"
            variant="outline"
            className="border-emerald-500/40 bg-emerald-500/12 text-emerald-800 dark:text-emerald-200"
          >
            <CheckCircle2Icon aria-hidden="true" />
            <span>{t('sidebar.sessionPrReadyToMerge')}</span>
          </Badge>,
        );
      }
      if (attention.isDraft) {
        pills.push(
          <Badge key="draft" variant="secondary">
            <span>{t('sidebar.sessionPrStateDraft')}</span>
          </Badge>,
        );
      }
      if (attention.reviewDecision === 'changes_requested') {
        pills.push(
          <Badge key="cr" variant="destructive">
            <MessageSquareWarningIcon aria-hidden="true" />
            <span>{t('sidebar.sessionPrChangesRequested')}</span>
          </Badge>,
        );
      }
      if (attention.unresolvedReviewThreadsCount > 0) {
        pills.push(
          <Badge
            key="threads"
            variant="outline"
            className="border-amber-500/40 bg-amber-500/12 text-amber-800 dark:text-amber-200"
          >
            <span>
              {attention.unresolvedReviewThreadsTruncated
                ? t('sidebar.sessionPrUnresolvedThreadsOverflow', {
                    count: attention.unresolvedReviewThreadsCount,
                  })
                : t('sidebar.sessionPrUnresolvedThreads', {
                    count: attention.unresolvedReviewThreadsCount,
                  })}
            </span>
          </Badge>,
        );
      }
      if (attention.hasFailingCi || attention.failingChecksCount > 0) {
        const failCount = Math.max(1, attention.failingChecksCount);
        const firstCheck = sanitizeTriageText(attention.failingChecks[0]);
        pills.push(
          <Badge key="ci-fail" variant="destructive">
            <CircleXIcon aria-hidden="true" />
            <span>
              {t('sidebar.sessionPrCiFailedCount', { count: failCount })}
              {firstCheck ? ` · ${firstCheck}` : ''}
            </span>
          </Badge>,
        );
      }
      if (hasConflict) {
        pills.push(
          <Badge key="conflict" variant="destructive">
            <AlertTriangleIcon aria-hidden="true" />
            <span>{t('sidebar.sessionPrConflict')}</span>
          </Badge>,
        );
      }
      if (attention.isBehind) {
        pills.push(
          <Badge
            key="behind"
            variant="outline"
            className="border-amber-500/40 bg-amber-500/12 text-amber-800 dark:text-amber-200"
          >
            <span>{t('sidebar.sessionPrBehindBase')}</span>
          </Badge>,
        );
      }
      if (attention.hasPendingCi || attention.pendingChecksCount > 0) {
        pills.push(
          <Badge
            key="ci-pending"
            variant="outline"
            className="border-sky-500/40 bg-sky-500/12 text-sky-800 dark:text-sky-200"
          >
            <Clock3Icon aria-hidden="true" />
            <span>
              {t('sidebar.sessionPrCiPendingCount', {
                count: Math.max(1, attention.pendingChecksCount),
              })}
            </span>
          </Badge>,
        );
      }
      if (attention.approvedByCount > 0) {
        const names = attention.approvedBy
          .slice(0, 2)
          .map((name) => sanitizeTriageText(name))
          .filter(Boolean)
          .join(', ');
        pills.push(
          <Badge
            key="approved"
            variant="outline"
            className="border-emerald-500/40 text-emerald-800 dark:text-emerald-200"
          >
            <span>
              {t('sidebar.sessionPrApproved')}
              {names ? `: ${names}` : ''}
            </span>
          </Badge>,
        );
      } else if (attention.reviewDecision === 'review_required') {
        pills.push(
          <Badge key="review-req" variant="outline">
            <span>{t('sidebar.sessionPrReviewRequired')}</span>
          </Badge>,
        );
      }
      if (attention.isMergeBlocked) {
        pills.push(
          <Badge key="blocked" variant="outline">
            <ShieldAlertIcon aria-hidden="true" />
            <span>{t('sidebar.sessionPrMergeBlocked')}</span>
          </Badge>,
        );
      }
      if (pills.length === 0) {
        pills.push(
          <Badge key="pending-snapshot" variant="secondary">
            <CircleDotIcon aria-hidden="true" />
            <span>
              {pr.activity
                ? t('triage.panel.stateOpen')
                : t('triage.panel.snapshotPending')}
            </span>
          </Badge>,
        );
      }
    }

    return pills;
  };

  const renderCard = (entry: PrTriageEntry) => {
    const href = canonicalSessionPrUrl(entry.pr.url);
    const externalSafe = Boolean(href && isExternalOpenUrl(href));
    const isRefreshing = refreshingKeys.has(entry.key);
    const refreshFailed = failedRefreshKeys.has(entry.key);
    const observedRel = entry.attention.observedAt
      ? formatRelativeTime(entry.attention.observedAt, t)
      : '';
    const branch = sanitizeTriageText(entry.worktree?.branch);

    return (
      <article
        key={entry.key}
        data-testid={`pr-triage-card-${entry.pr.number}`}
        data-pr-triage-bucket={entry.bucket}
        className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3.5 text-card-foreground shadow-xs"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center gap-1 text-sm font-semibold text-foreground">
                <GitPullRequestIcon
                  className="size-4 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
                <span>#{entry.pr.number}</span>
              </span>
              {entry.workspaceLabel && (
                <span className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                  <FolderIcon className="size-3 shrink-0" aria-hidden="true" />
                  <span className="truncate">{entry.workspaceLabel}</span>
                </span>
              )}
              {branch && (
                <span className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                  <GitBranchIcon
                    className="size-3 shrink-0"
                    aria-hidden="true"
                  />
                  <span className="truncate">
                    {t('triage.panel.worktreeBranch', { branch })}
                  </span>
                </span>
              )}
            </div>
            <p className="text-sm font-medium text-foreground break-words">
              {entry.sessionTitle || t('triage.attention.untitledSession')}
            </p>
          </div>
          {observedRel && (
            <span className="shrink-0 text-xs text-muted-foreground">
              {observedRel}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {renderSignals(entry)}
        </div>

        {refreshFailed && (
          <p role="status" className="text-xs text-destructive">
            {t('triage.panel.refreshFailed')}
          </p>
        )}

        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <Button
            type="button"
            variant="default"
            data-testid={`pr-triage-open-session-${entry.pr.number}`}
            onClick={() => onOpenSession(entry.sessionId, entry.workspaceCwd)}
            className="min-h-[44px] h-auto flex-1 gap-1.5 px-3 py-2 text-xs sm:flex-none"
          >
            <MessageSquareIcon className="size-3.5" aria-hidden="true" />
            <span>{t('triage.panel.openSession')}</span>
          </Button>

          {entry.bucket === 'closeout' && (
            <Button
              type="button"
              variant="secondary"
              data-testid={`pr-triage-closeout-${entry.pr.number}`}
              onClick={() => setCloseoutEntry(entry)}
              className="min-h-[44px] h-auto flex-1 gap-1.5 px-3 py-2 text-xs sm:flex-none"
            >
              <ArchiveIcon className="size-3.5" aria-hidden="true" />
              <span>{t('triage.panel.closeoutAction')}</span>
            </Button>
          )}

          {sessionPrRefreshEnabled && (
            <Button
              type="button"
              variant="outline"
              data-testid={`pr-triage-refresh-${entry.pr.number}`}
              disabled={isRefreshing || batchProgress !== null}
              onClick={() => void handleRefreshOne(entry)}
              className="min-h-[44px] h-auto gap-1.5 px-3 py-2 text-xs"
            >
              <RefreshCwIcon
                className={`size-3.5 ${isRefreshing ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>
                {isRefreshing
                  ? t('triage.panel.refreshingPr')
                  : t('triage.panel.refreshPr')}
              </span>
            </Button>
          )}

          {externalSafe && (
            <Button
              asChild
              variant="ghost"
              data-testid={`pr-triage-external-${entry.pr.number}`}
              className="min-h-[44px] h-auto gap-1.5 px-3 py-2 text-xs text-muted-foreground"
            >
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => {
                  openExternal(event, href);
                }}
              >
                <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
                <span>{t('triage.panel.openExternal')}</span>
              </a>
            </Button>
          )}
        </div>
      </article>
    );
  };

  const groupedByBucket = useMemo(() => {
    const groups = new Map<PrTriageBucket, PrTriageEntry[]>();
    for (const bucket of PR_TRIAGE_BUCKETS) {
      groups.set(bucket, []);
    }
    for (const entry of visibleEntries) {
      groups.get(entry.bucket)?.push(entry);
    }
    return PR_TRIAGE_BUCKETS.map((bucket) => ({
      bucket,
      entries: groups.get(bucket) ?? [],
    })).filter((group) => group.entries.length > 0);
  }, [visibleEntries]);

  return (
    <div
      data-testid="pr-triage-panel"
      className="mx-auto flex w-full max-w-5xl flex-col gap-4"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          {!hideTitle && (
            <h2 className="text-base font-semibold text-foreground">
              {t('triage.panel.title')}
            </h2>
          )}
          <p className="text-xs text-muted-foreground">
            {t('triage.panel.subtitle')}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!lockedWorkspaceCwd && workspaceOptions.length > 1 && (
            <select
              aria-label={t('triage.panel.workspaceFilterLabel')}
              data-testid="pr-triage-workspace-filter"
              value={effectiveWorkspaceFilter}
              onChange={(event) => setWorkspaceFilter(event.target.value)}
              className="min-h-[44px] max-w-full rounded-lg border border-border bg-background px-3 py-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <option value="all">
                {t('triage.panel.allWorkspaces')} ({allEntries.length})
              </option>
              {workspaceOptions.map((opt) => (
                <option key={opt.cwd} value={opt.cwd}>
                  {opt.label} ({opt.count})
                </option>
              ))}
            </select>
          )}

          {sessionPrRefreshEnabled && (
            <Button
              type="button"
              variant="outline"
              data-testid="pr-triage-refresh-all"
              disabled={batchProgress !== null || visibleEntries.length === 0}
              onClick={() => void handleRefreshAll()}
              className="min-h-[44px] h-auto gap-1.5 px-3 py-2 text-xs"
            >
              <RefreshCwIcon
                className={`size-3.5 ${batchProgress ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>
                {batchProgress
                  ? t('triage.panel.refreshingProgress', {
                      done: batchProgress.done,
                      total: batchProgress.total,
                    })
                  : t('triage.panel.refreshAll')}
              </span>
            </Button>
          )}
        </div>
      </div>

      {batchFailedCount > 0 && (
        <p
          role="status"
          data-testid="pr-triage-batch-error"
          className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          {t('triage.panel.batchRefreshFailed', { count: batchFailedCount })}
        </p>
      )}

      <div
        role="tablist"
        aria-label={t('triage.panel.title')}
        className="flex flex-wrap items-center gap-1.5"
      >
        <button
          type="button"
          role="tab"
          aria-selected={bucketFilter === 'all'}
          data-testid="pr-triage-bucket-all"
          onClick={() => setBucketFilter('all')}
          className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
            bucketFilter === 'all'
              ? 'border-primary bg-primary text-primary-foreground'
              : 'border-border bg-background text-foreground hover:bg-muted'
          }`}
        >
          <span>{t('triage.panel.bucket.all')}</span>
          <span className="opacity-80">{bucketCounts.total}</span>
        </button>

        {PR_TRIAGE_BUCKETS.map((bucket) => {
          const active = bucketFilter === bucket;
          const count = bucketCounts[bucket];
          return (
            <button
              key={bucket}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`pr-triage-bucket-${bucket}`}
              onClick={() => setBucketFilter(bucket)}
              className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition-colors ${
                active
                  ? 'border-primary bg-primary text-primary-foreground'
                  : 'border-border bg-background text-foreground hover:bg-muted'
              }`}
            >
              <span
                className={`size-2 shrink-0 rounded-full ${
                  active ? 'bg-primary-foreground' : BUCKET_DOT_CLASS[bucket]
                }`}
                aria-hidden="true"
              />
              <span>{t(`triage.panel.bucket.${bucket}`)}</span>
              <span className="opacity-80">{count}</span>
            </button>
          );
        })}
      </div>

      {loading && allEntries.length === 0 ? (
        <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
          <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
          <span>{t('triage.panel.loading')}</span>
        </div>
      ) : visibleEntries.length === 0 ? (
        <div
          data-testid="pr-triage-empty"
          className="rounded-xl border border-dashed border-border p-8 text-center text-sm text-muted-foreground"
        >
          {allEntries.length === 0
            ? t('triage.panel.empty')
            : t('triage.panel.emptyFiltered')}
        </div>
      ) : bucketFilter === 'all' ? (
        <div className="space-y-5">
          {groupedByBucket.map(({ bucket, entries }) => (
            <section
              key={bucket}
              data-testid={`pr-triage-section-${bucket}`}
              className="space-y-2.5"
            >
              <header className="flex items-center gap-2">
                <span
                  className={`size-2.5 rounded-full ${BUCKET_DOT_CLASS[bucket]}`}
                  aria-hidden="true"
                />
                <h3
                  className={`text-sm font-semibold ${BUCKET_HEADER_CLASS[bucket]}`}
                >
                  {t(`triage.panel.bucket.${bucket}`)}
                </h3>
                <Badge variant="secondary">{entries.length}</Badge>
              </header>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {entries.map(renderCard)}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {visibleEntries.map(renderCard)}
        </div>
      )}

      <PrCloseoutDialog
        entry={closeoutEntry}
        lockedWorkspaceCwd={lockedWorkspaceCwd}
        onClose={() => setCloseoutEntry(null)}
        onCompleted={handleCloseoutCompleted}
      />
    </div>
  );
}
