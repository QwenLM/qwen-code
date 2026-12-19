/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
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
import {
  GitHubPrsErrorState,
  GitHubPrsToolbar,
  parsePrsLoadError,
  type PrsLoadError,
} from './GitHubPrsToolbar';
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
  const hasReviewBadge =
    pr.reviewDecision === 'approved' ||
    pr.reviewDecision === 'changes_requested' ||
    pr.reviewDecision === 'review_required';
  const hasChecks =
    pr.checks === 'passing' ||
    pr.checks === 'failing' ||
    pr.checks === 'pending';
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
          {(stateBadge || hasReviewBadge || hasChecks) && (
            <span className={styles.prStatus}>
              {stateBadge}
              <ReviewBadge decision={pr.reviewDecision} />
              {hasChecks && <ChecksIcon checks={pr.checks} />}
            </span>
          )}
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
function fallbackPullRequest(
  number: number,
  url?: string,
): DaemonGitHubPullRequest {
  return {
    number,
    title: '',
    url: url ?? '',
    author: '',
    headRefName: '',
    state: 'open',
    reviewDecision: null,
    checks: 'none',
    updatedAt: 0,
  };
}

export function GitHubPrsContent({
  workspaceCwd,
  sessionId,
  gitCwd,
  gitSessionId,
  initialPrNumber,
  initialPrUrl,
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
  /** Open this PR detail (and its decision console) once the list loads. */
  initialPrNumber?: number;
  initialPrUrl?: string;
  onOpenSession?: (sessionId: string) => void;
  onNewWorktreeSession?: () => void;
  onSubtitleChange?: (subtitle: string | undefined) => void;
  /** Called when an in-row action starts or jumps to a session. */
  onActionTriggered?: () => void;
  /** Opens the Create PR workflow directly from the Pull Requests tab. */
  onCreatePr?: () => void;
}) {
  const { client, capabilities } = useWorkspace();
  const supportsRefresh =
    capabilities?.features?.includes('workspace_github_prs_refresh') === true;
  const { t } = useI18n();
  const contentRef = useRef<HTMLDivElement | null>(null);
  const restoreRowNumberRef = useRef<number | null>(null);
  const autofixCtx = useAutofixPrOptional();
  const watchIndex = autofixCtx?.watchIndex;
  const { linksByPrUrl, recordBoundSession } =
    useWorkspacePrSessionLinks(workspaceCwd);

  const [list, setList] = useState<DaemonGitHubPullRequestList | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<PrsLoadError | null>(null);
  const [refreshError, setRefreshError] = useState<PrsLoadError | null>(null);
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
  const listRef = useRef<DaemonGitHubPullRequestList | null>(null);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const lastWorkspaceRef = useRef<string | null>(null);
  const targetKey =
    initialPrNumber !== undefined
      ? `${initialPrNumber}:${initialPrUrl ?? ''}`
      : undefined;
  const resolvedTargetKeyRef = useRef<string | null>(null);
  const fallbackTargetRef = useRef<{
    key: string;
    controller: AbortController;
  } | null>(null);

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

  const loadPullRequests = useCallback(
    (mode: 'query' | 'refresh') => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++requestSeqRef.current;

      if (lastWorkspaceRef.current !== workspaceCwd) {
        lastWorkspaceRef.current = workspaceCwd;
        listRef.current = null;
        setList(null);
      }
      if (mode === 'refresh') {
        if (listRef.current === null) {
          setLoading(true);
          setRefreshing(false);
          setError(null);
          setRefreshError(null);
        } else {
          setRefreshing(true);
          setRefreshError(null);
        }
      } else {
        setLoading(true);
        setRefreshing(false);
        setError(null);
        setRefreshError(null);
      }

      const hasExplicitQuery =
        stateFilter !== 'open' ||
        serverAuthor !== undefined ||
        committedSearch !== undefined ||
        limit !== PR_LIST_DEFAULT_LIMIT;
      const query: DaemonGitHubPullRequestsQuery = {
        ...(hasExplicitQuery
          ? {
              state: stateFilter,
              ...(serverAuthor !== undefined ? { author: serverAuthor } : {}),
              ...(committedSearch !== undefined
                ? { search: committedSearch }
                : {}),
              limit,
            }
          : {}),
        ...(mode === 'refresh' && supportsRefresh ? { refresh: true } : {}),
        signal: controller.signal,
      };

      void client
        .workspaceByCwd(workspaceCwd)
        .workspaceGitHubPullRequests(query)
        .then((result) => {
          if (requestSeqRef.current !== seq || controller.signal.aborted) {
            return;
          }
          listRef.current = result;
          setList(result);
          setNow(Date.now() / 1000);
          setError(null);
          setRefreshError(null);
          setLoading(false);
          setRefreshing(false);
        })
        .catch((err: unknown) => {
          if (requestSeqRef.current !== seq || controller.signal.aborted) {
            return;
          }
          const parsed = parsePrsLoadError(err);
          if (listRef.current !== null) {
            setRefreshError(parsed);
          } else {
            setError(parsed);
          }
          setLoading(false);
          setRefreshing(false);
        });
    },
    [
      client,
      committedSearch,
      limit,
      serverAuthor,
      stateFilter,
      supportsRefresh,
      workspaceCwd,
    ],
  );

  useEffect(() => {
    loadPullRequests('query');
    return () => {
      requestSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [loadPullRequests]);

  useEffect(
    () => () => {
      fallbackTargetRef.current?.controller.abort();
      fallbackTargetRef.current = null;
    },
    [],
  );

  useEffect(() => {
    resolvedTargetKeyRef.current = null;
    fallbackTargetRef.current?.controller.abort();
    fallbackTargetRef.current = null;
    if (initialPrNumber === undefined) return;
    setSelectedPr(null);
  }, [initialPrNumber, initialPrUrl, targetKey]);

  useEffect(() => {
    if (
      initialPrNumber === undefined ||
      targetKey === undefined ||
      resolvedTargetKeyRef.current === targetKey
    ) {
      return;
    }
    if (list === null && loading) return;
    if (list?.available) {
      const found = list.pullRequests.find(
        (candidate) => candidate.number === initialPrNumber,
      );
      if (found) {
        resolvedTargetKeyRef.current = targetKey;
        setSelectedPr(found);
        return;
      }
    }
    if (fallbackTargetRef.current?.key === targetKey) return;
    const controller = new AbortController();
    fallbackTargetRef.current = { key: targetKey, controller };
    void client
      .workspaceByCwd(workspaceCwd)
      .workspaceGitHubPullRequests({
        state: 'all',
        search: initialPrUrl ?? `#${initialPrNumber}`,
        limit: PR_LIST_DEFAULT_LIMIT,
        signal: controller.signal,
      })
      .then((result) => {
        if (controller.signal.aborted) return;
        const found = result.available
          ? result.pullRequests.find(
              (candidate) => candidate.number === initialPrNumber,
            )
          : undefined;
        resolvedTargetKeyRef.current = targetKey;
        setSelectedPr(
          found ?? fallbackPullRequest(initialPrNumber, initialPrUrl),
        );
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        resolvedTargetKeyRef.current = targetKey;
        setSelectedPr(fallbackPullRequest(initialPrNumber, initialPrUrl));
      });
  }, [
    client,
    initialPrNumber,
    initialPrUrl,
    list,
    loading,
    targetKey,
    workspaceCwd,
  ]);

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

  const handleRefresh = useCallback(() => {
    loadPullRequests('refresh');
  }, [loadPullRequests]);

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
          onDecisionMutated={handleRefresh}
        />
      </div>
    );
  }

  const showNewPrButton =
    Boolean(onCreatePr) && error === null && list?.available === true;
  const showFilterBar =
    error?.kind !== 'cli_unavailable' &&
    !(list !== null && !list.available) &&
    (list !== null || !isDefaultView);

  let body: ReactNode;
  if (loading && list === null) {
    body = <div className={styles.placeholder}>{t('githubPrs.loading')}</div>;
  } else if (error && list === null) {
    body = <GitHubPrsErrorState error={error} onRetry={handleRefresh} />;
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
      {list?.available ? (
        <GitHubPrsToolbar
          fetchedAt={list.fetchedAt}
          refreshing={refreshing}
          refreshError={refreshError}
          canRefresh={supportsRefresh}
          onRefresh={handleRefresh}
          leadingAction={
            showNewPrButton ? (
              <button
                type="button"
                className={styles.newPrBtn}
                onClick={onCreatePr}
                data-testid="prs-new-pr-button"
              >
                <PlusIcon size={14} aria-hidden="true" />
                <span>{t('gitPrCreate.newPrButton')}</span>
              </button>
            ) : undefined
          }
        />
      ) : null}
      {body}
    </div>
  );
}
