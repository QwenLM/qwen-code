/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  CheckIcon,
  ClockIcon,
  ExternalLinkIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
  PlusIcon,
  XIcon,
} from 'lucide-react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonGitHubPullRequest,
  DaemonGitHubPullRequestChecks,
  DaemonGitHubPullRequestList,
  DaemonGitHubPullRequestsQuery,
} from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import { getDaemonErrorCode } from '../../daemon/session/session-context';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { timeAgo } from '../../utils/timeAgo';
import { AutofixPrActionButton } from '../autofixPr/AutofixPrActionButton';
import { useAutofixPrOptional } from '../autofixPr/AutofixPrContext';
import {
  PR_LIST_DEFAULT_LIMIT,
  computePrQuickFilterCounts,
  filterAndSortPullRequests,
  formatPrBranchDisplay,
  isPrNeedsAttention,
  sanitizeServerSearchQuery,
  type GitHubPrQuickFilter,
  type GitHubPrSortOrder,
  type GitHubPrStateFilter,
} from './github-prs-filter-model';
import {
  findLinkedSessionsForPr,
  useWorkspacePrSessionLinks,
  type LinkedPrSession,
} from './github-prs-session-links';
import { GitHubPrDetailView } from './GitHubPrDetailView';
import { GitHubPrRowActions } from './GitHubPrRowActions';
import { GitHubPrsFilterBar } from './GitHubPrsFilterBar';
import styles from './GitHubPrsDialog.module.css';

const SEARCH_DEBOUNCE_MS = 400;

function ReviewBadge({
  decision,
}: {
  decision: DaemonGitHubPullRequest['reviewDecision'];
}) {
  const { t } = useI18n();
  if (decision === 'approved') {
    return (
      <span className={`${styles.badge} ${styles.badgeApproved}`}>
        {t('githubPrs.reviewApproved')}
      </span>
    );
  }
  if (decision === 'changes_requested') {
    return (
      <span className={`${styles.badge} ${styles.badgeChanges}`}>
        {t('githubPrs.reviewChanges')}
      </span>
    );
  }
  if (decision === 'review_required') {
    return (
      <span className={`${styles.badge} ${styles.badgeReviewRequired}`}>
        {t('githubPrs.reviewRequired')}
      </span>
    );
  }
  return null;
}

function ChecksIcon({ checks }: { checks: DaemonGitHubPullRequestChecks }) {
  const { t } = useI18n();
  if (checks === 'none') return null;
  if (checks === 'passing') {
    return (
      <span
        className={styles.checksPassing}
        role="img"
        aria-label={t('githubPrs.checksPassing')}
        title={t('githubPrs.checksPassing')}
      >
        <CheckIcon size={13} aria-hidden="true" />
      </span>
    );
  }
  if (checks === 'failing') {
    return (
      <span
        className={styles.checksFailing}
        role="img"
        aria-label={t('githubPrs.checksFailing')}
        title={t('githubPrs.checksFailing')}
      >
        <XIcon size={13} aria-hidden="true" />
      </span>
    );
  }
  return (
    <span
      className={styles.checksPending}
      role="img"
      aria-label={t('githubPrs.checksPending')}
      title={t('githubPrs.checksPending')}
    >
      <ClockIcon size={13} aria-hidden="true" />
    </span>
  );
}

function PullRequestStateIcon({
  state,
}: {
  state: DaemonGitHubPullRequest['state'];
}) {
  switch (state) {
    case 'draft':
      return (
        <GitPullRequestDraftIcon
          size={13}
          className={styles.stateDraft}
          aria-hidden="true"
        />
      );
    case 'merged':
      return (
        <GitMergeIcon
          size={13}
          className={styles.stateMerged}
          aria-hidden="true"
        />
      );
    case 'closed':
      return (
        <GitPullRequestClosedIcon
          size={13}
          className={styles.stateClosed}
          aria-hidden="true"
        />
      );
    default:
      return (
        <GitPullRequestIcon
          size={13}
          className={styles.stateOpen}
          aria-hidden="true"
        />
      );
  }
}

function PullRequestRow({
  pr,
  now,
  workspaceCwd,
  sessionId,
  linkedSessions,
  onOpenSession,
  onNewWorktreeSession,
  onBoundToSession,
  onOpenDetail,
  onActionTriggered,
}: {
  pr: DaemonGitHubPullRequest;
  now: number;
  workspaceCwd: string;
  sessionId?: string;
  linkedSessions: readonly LinkedPrSession[];
  onOpenSession?: (sessionId: string) => void;
  onNewWorktreeSession?: () => void;
  onBoundToSession?: (prUrl: string, sessionId: string) => void;
  onOpenDetail: (pr: DaemonGitHubPullRequest) => void;
  onActionTriggered?: () => void;
}) {
  const { t, language } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const stateBadge =
    pr.state === 'merged' ? (
      <span
        data-testid={`github-pr-state-badge-merged-${pr.number}`}
        className={`${styles.badge} ${styles.badgeMerged}`}
      >
        {t('workspacePrsS2.badge.merged')}
      </span>
    ) : pr.state === 'closed' ? (
      <span
        data-testid={`github-pr-state-badge-closed-${pr.number}`}
        className={`${styles.badge} ${styles.badgeClosed}`}
      >
        {t('workspacePrsS2.badge.closed')}
      </span>
    ) : null;
  const needsAutofixAttention = isPrNeedsAttention(pr);
  const branchDisplay = formatPrBranchDisplay(pr);
  const openLabel = t('githubPrs.open', { number: pr.number });

  return (
    <div className={styles.prRow} data-testid={`github-pr-row-${pr.number}`}>
      <button
        type="button"
        className={styles.prMain}
        onClick={() => onOpenDetail(pr)}
        data-testid={`pr-row-${pr.number}`}
      >
        <span className={styles.prLine}>
          <PullRequestStateIcon state={pr.state} />
          <span className={styles.prTitle}>{pr.title}</span>
          {stateBadge}
          <ReviewBadge decision={pr.reviewDecision} />
          <ChecksIcon checks={pr.checks} />
        </span>
        <span className={styles.prMeta}>
          #{pr.number}
          {branchDisplay.text ? (
            <>
              {' · '}
              <span
                className={
                  branchDisplay.isStacked ? styles.stackedBranch : undefined
                }
                title={
                  branchDisplay.isStacked && branchDisplay.baseRefName
                    ? t('workspacePrsS2.stackedTargetTooltip', {
                        base: branchDisplay.baseRefName,
                      })
                    : undefined
                }
              >
                {branchDisplay.text}
              </span>
            </>
          ) : null}
          {pr.author ? ` · ${pr.author}` : ''} ·{' '}
          {timeAgo(pr.updatedAt, now, language)}
        </span>
      </button>
      <div className={styles.prRowActions}>
        <a
          href={pr.url}
          target="_blank"
          rel="noopener noreferrer"
          className={styles.externalLinkBtn}
          aria-label={openLabel}
          title={openLabel}
          onClick={(event) => openExternalLink(event, pr.url)}
          data-testid={`pr-row-external-${pr.number}`}
        >
          <ExternalLinkIcon size={14} aria-hidden="true" />
        </a>
        <AutofixPrActionButton
          prNumber={pr.number}
          prUrl={pr.url}
          prState={pr.state}
          workspaceCwd={workspaceCwd}
          prominent={needsAutofixAttention}
          onTriggered={onActionTriggered}
        />
        <GitHubPrRowActions
          pr={pr}
          workspaceCwd={workspaceCwd}
          sessionId={sessionId}
          linkedSessions={linkedSessions}
          onOpenSession={onOpenSession}
          onNewWorktreeSession={onNewWorktreeSession}
          onBoundToSession={onBoundToSession}
        />
      </div>
    </div>
  );
}

/**
 * Pull requests tab content rendered inside {@link GitDialog}.
 *
 * Clicking a PR row opens an in-app detail view with lazy-loaded changed files;
 * each row also keeps a direct external link icon button to GitHub.
 */
export function GitHubPrsContent({
  workspaceCwd,
  sessionId,
  gitCwd,
  gitSessionId,
  onOpenSession,
  onNewWorktreeSession,
  onSubtitleChange,
  onActionTriggered,
  onCreatePr,
}: {
  workspaceCwd: string;
  sessionId?: string;
  gitCwd?: string;
  gitSessionId?: string;
  onOpenSession?: (sessionId: string) => void;
  onNewWorktreeSession?: () => void;
  onSubtitleChange?: (subtitle: string | undefined) => void;
  /** Called when an in-row action starts or jumps to a session. */
  onActionTriggered?: () => void;
  /** Opens the Create PR workflow directly from the Pull Requests tab. */
  onCreatePr?: () => void;
}) {
  const { client } = useWorkspace();
  const { t } = useI18n();
  const contentRef = useRef<HTMLDivElement | null>(null);
  const restoreRowNumberRef = useRef<number | null>(null);
  const autofixCtx = useAutofixPrOptional();
  const watchIndex = autofixCtx?.watchIndex;
  const { linksByPrUrl, recordBoundSession } =
    useWorkspacePrSessionLinks(workspaceCwd);

  const [list, setList] = useState<DaemonGitHubPullRequestList | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<string | null>(null);
  const [selectedPr, setSelectedPr] = useState<DaemonGitHubPullRequest | null>(
    null,
  );
  const [now, setNow] = useState(Date.now() / 1000);

  const [stateFilter, setStateFilter] = useState<GitHubPrStateFilter>('open');
  const [quickFilter, setQuickFilter] = useState<GitHubPrQuickFilter>('all');
  const [sortOrder, setSortOrder] = useState<GitHubPrSortOrder>('updated');
  const [searchInput, setSearchInput] = useState('');
  const [committedSearch, setCommittedSearch] = useState<string | undefined>(
    undefined,
  );
  const committedSearchRef = useRef<string | undefined>(undefined);
  const [limit, setLimit] = useState(PR_LIST_DEFAULT_LIMIT);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now() / 1000), 60_000);
    return () => clearInterval(id);
  }, []);

  useEffect(
    () => () => {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
      }
    },
    [],
  );

  const serverAuthor = quickFilter === 'mine' ? '@me' : undefined;

  const commitServerSearch = (nextRaw: string) => {
    const nextSearch = sanitizeServerSearchQuery(nextRaw);
    if (nextSearch === committedSearchRef.current) return;
    committedSearchRef.current = nextSearch;
    setCommittedSearch(nextSearch);
    setLimit(PR_LIST_DEFAULT_LIMIT);
  };

  const handleSearchInputChange = (nextValue: string) => {
    setSearchInput(nextValue);
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (!nextValue.trim()) {
      commitServerSearch('');
      return;
    }
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      commitServerSearch(nextValue);
    }, SEARCH_DEBOUNCE_MS);
  };

  const handleSearchSubmit = () => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    commitServerSearch(searchInput);
  };

  const handleStateFilterChange = (nextState: GitHubPrStateFilter) => {
    if (nextState === stateFilter) return;
    setStateFilter(nextState);
    setLimit(PR_LIST_DEFAULT_LIMIT);
    if (nextState !== 'open' && quickFilter === 'draft') {
      setQuickFilter('all');
    }
  };

  const handleQuickFilterChange = (nextFilter: GitHubPrQuickFilter) => {
    if (nextFilter === quickFilter) return;
    const authorChanged = (quickFilter === 'mine') !== (nextFilter === 'mine');
    setQuickFilter(nextFilter);
    if (authorChanged) setLimit(PR_LIST_DEFAULT_LIMIT);
  };

  const handleResetFilters = () => {
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    setSearchInput('');
    committedSearchRef.current = undefined;
    setCommittedSearch(undefined);
    setQuickFilter('all');
    setStateFilter('open');
    setSortOrder('updated');
    setLimit(PR_LIST_DEFAULT_LIMIT);
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setFailure(null);
    const hasExplicitQuery =
      stateFilter !== 'open' ||
      serverAuthor !== undefined ||
      committedSearch !== undefined ||
      limit !== PR_LIST_DEFAULT_LIMIT;
    const query: DaemonGitHubPullRequestsQuery | undefined = hasExplicitQuery
      ? {
          state: stateFilter,
          ...(serverAuthor ? { author: serverAuthor } : {}),
          ...(committedSearch ? { search: committedSearch } : {}),
          limit,
        }
      : undefined;
    const ws = client.workspaceByCwd(workspaceCwd);
    const request = query
      ? ws.workspaceGitHubPullRequests(query)
      : ws.workspaceGitHubPullRequests();
    request
      .then((result) => {
        if (!cancelled) {
          setList(result);
          setNow(Date.now() / 1000);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) setFailure(getDaemonErrorCode(error) ?? 'unknown');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [client, workspaceCwd, stateFilter, serverAuthor, committedSearch, limit]);

  useEffect(() => {
    if (selectedPr) return;
    const number = restoreRowNumberRef.current;
    if (number === null) return;
    restoreRowNumberRef.current = null;
    contentRef.current
      ?.querySelector<HTMLButtonElement>(`[data-testid="pr-row-${number}"]`)
      ?.focus();
  }, [selectedPr]);

  const rawPullRequests = useMemo(
    () => (list?.available ? list.pullRequests : []),
    [list],
  );
  const counts = useMemo(
    () => computePrQuickFilterCounts(rawPullRequests, watchIndex),
    [rawPullRequests, watchIndex],
  );
  const localSearch = useMemo(() => {
    const sanitized = sanitizeServerSearchQuery(searchInput);
    if (
      sanitized !== undefined &&
      committedSearch !== undefined &&
      sanitized === committedSearch
    ) {
      return '';
    }
    return searchInput;
  }, [searchInput, committedSearch]);
  const visiblePullRequests = useMemo(
    () =>
      filterAndSortPullRequests(rawPullRequests, {
        search: localSearch,
        quickFilter,
        sortOrder,
        watchIndex,
      }),
    [rawPullRequests, localSearch, quickFilter, sortOrder, watchIndex],
  );

  const isDefaultView =
    stateFilter === 'open' &&
    quickFilter === 'all' &&
    !searchInput.trim() &&
    committedSearch === undefined;

  const subtitle = !list?.available
    ? undefined
    : isDefaultView
      ? t('githubPrs.subtitle', { count: rawPullRequests.length })
      : visiblePullRequests.length !== rawPullRequests.length
        ? t('workspacePrsS2.subtitleFiltered', {
            visible: visiblePullRequests.length,
            total: rawPullRequests.length,
          })
        : t('workspacePrsS2.subtitleStateCount', {
            count: visiblePullRequests.length,
            state: t(`workspacePrsS2.state.${stateFilter}`),
          });

  useEffect(() => {
    if (selectedPr) {
      onSubtitleChange?.(`#${selectedPr.number}`);
      return;
    }
    onSubtitleChange?.(subtitle);
  }, [selectedPr, subtitle, onSubtitleChange]);

  if (selectedPr) {
    return (
      <div className={styles.content} ref={contentRef}>
        <GitHubPrDetailView
          pr={selectedPr}
          workspaceCwd={workspaceCwd}
          gitCwd={gitCwd}
          gitSessionId={gitSessionId}
          now={now}
          onBack={() => {
            restoreRowNumberRef.current = selectedPr.number;
            setSelectedPr(null);
          }}
          onActionTriggered={onActionTriggered}
        />
      </div>
    );
  }

  const showNewPrButton =
    Boolean(onCreatePr) &&
    !loading &&
    failure === null &&
    list?.available === true;

  const showFilterBar =
    failure !== 'github_cli_unavailable' &&
    !(list !== null && !list.available) &&
    (list !== null || !isDefaultView);

  let body: ReactNode;
  if (loading && list === null) {
    body = <div className={styles.placeholder}>{t('githubPrs.loading')}</div>;
  } else if (failure === 'github_cli_unavailable') {
    body = (
      <div className={styles.placeholder}>{t('githubPrs.cliUnavailable')}</div>
    );
  } else if (failure !== null) {
    body = <div className={styles.placeholder}>{t('githubPrs.error')}</div>;
  } else if (!list || !list.available) {
    body = (
      <div className={styles.placeholder}>{t('githubPrs.unavailable')}</div>
    );
  } else if (rawPullRequests.length === 0) {
    body = (
      <div className={styles.placeholder}>
        {isDefaultView ? (
          t('githubPrs.empty')
        ) : (
          <div className={styles.emptyFiltered}>
            <span>
              {quickFilter === 'all' && !searchInput.trim()
                ? t('workspacePrsS2.emptyState', {
                    state: t(`workspacePrsS2.state.${stateFilter}`),
                  })
                : t('workspacePrsS2.emptyFiltered')}
            </span>
            <button
              type="button"
              className={styles.resetFiltersBtn}
              onClick={handleResetFilters}
            >
              {t('workspacePrsS2.resetFilters')}
            </button>
          </div>
        )}
      </div>
    );
  } else if (visiblePullRequests.length === 0) {
    body = (
      <div className={styles.placeholder}>
        <div className={styles.emptyFiltered}>
          <span>{t('workspacePrsS2.emptyFiltered')}</span>
          <button
            type="button"
            className={styles.resetFiltersBtn}
            onClick={handleResetFilters}
          >
            {t('workspacePrsS2.resetFilters')}
          </button>
        </div>
      </div>
    );
  } else {
    body = (
      <div className={styles.prList}>
        {visiblePullRequests.map((pr) => (
          <PullRequestRow
            key={pr.number}
            pr={pr}
            now={now}
            workspaceCwd={workspaceCwd}
            sessionId={sessionId}
            linkedSessions={findLinkedSessionsForPr(linksByPrUrl, pr.url)}
            onOpenSession={onOpenSession}
            onNewWorktreeSession={onNewWorktreeSession}
            onBoundToSession={recordBoundSession}
            onOpenDetail={setSelectedPr}
            onActionTriggered={onActionTriggered}
          />
        ))}
      </div>
    );
  }

  return (
    <div className={styles.content} ref={contentRef}>
      {showNewPrButton && (
        <div className={styles.toolbar}>
          <button
            type="button"
            className={styles.newPrBtn}
            onClick={onCreatePr}
            data-testid="prs-new-pr-button"
          >
            <PlusIcon size={14} aria-hidden="true" />
            <span>{t('gitPrCreate.newPrButton')}</span>
          </button>
        </div>
      )}
      {showFilterBar && (
        <GitHubPrsFilterBar
          searchInput={searchInput}
          onSearchInputChange={handleSearchInputChange}
          onSearchSubmit={handleSearchSubmit}
          stateFilter={stateFilter}
          onStateFilterChange={handleStateFilterChange}
          quickFilter={quickFilter}
          onQuickFilterChange={handleQuickFilterChange}
          sortOrder={sortOrder}
          onSortOrderChange={setSortOrder}
          counts={counts}
          truncated={Boolean(list?.truncated)}
          loadedCount={rawPullRequests.length}
          limit={list?.limit ?? limit}
          loading={loading}
          onLoadMore={setLimit}
        />
      )}
      {body}
    </div>
  );
}
